import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { files, sleep, startApp } from './helpers.mjs';

let app, owner, beginner, medium, expert, stranger;
let room, R, T, admin; // new owner and room for every test

before(async () => {
  app = await startApp();
  [owner, beginner, medium, expert, stranger] = await Promise.all(
    ['dueno', 'basico', 'medio', 'experto', 'ajeno'].map((u) => app.login(`${u}@example.com`))
  );
});
after(() => app.stop());

let k = 0;
beforeEach(async () => {
  owner = await app.makePro(await app.login(`dueno${++k}@example.com`));
  room = await app.createRoom(owner);
  R = room.roomId; T = room.tokens;
  admin = await app.connect(R, { cookie: owner.cookie });
  for (const [u, level] of [[beginner, 'modbeginner'], [medium, 'modmedium'], [expert, 'modexpert']]) admin.send({ type: 'mods:add', email: u.email, level });
  await admin.next('mods:list', (m) => m.allowedMods.length === 3);
  await admin.flush();
});

const text = (u, t = 'hola', token = T.modToken) => app.call(`/api/rooms/${R}/text`, { method: 'POST', cookie: u?.cookie, body: { token, text: t } });
const up = (u, file, token = T.modToken) => app.upload(R, { token, cookie: u?.cookie, ...file });
const joinStubborn = (u) => app.connectStubborn(R, { token: T.modToken, cookie: u.cookie });
const join = (u) => app.connect(R, { token: T.modToken, cookie: u?.cookie });
const live = async () => { admin.send({ type: 'room:settings', settings: { allowModsLive: true } }); await admin.next('room:settings', (m) => m.settings.allowModsLive); };

/** What this disconnected client sends must not reach the board, and it must not count as online. */
async function assertIgnored(s) {
  s.send({ type: 'stage:text', text: 'expulsado' });
  await sleep(200);
  await admin.flush();
  s.close();
  assert.ok(!admin.msgs.some((m) => m.type === 'stage:added'), 'un cliente expulsado ha escrito en el directo');
  assert.equal(admin.msgs.filter((m) => m.type === 'presence').at(-1).presence.mods, 0);
}

test('el enlace de mod no basta: hace falta sesión y estar en la lista', async () => {
  for (const u of [null, stranger]) {
    assert.equal((await join(u)).status, 403);
    assert.equal((await text(u)).status, 403);
    assert.equal((await up(u, files.png)).status, 403);
  }
});

test('quien tiene el enlace pero no está en la lista no ve el título ni el dueño de la sala', async () => {
  for (const u of [null, stranger]) {
    const r = await app.call(`/api/rooms/${R}/auth?token=${T.modToken}`, { cookie: u?.cookie });
    assert.ok(!r.text.includes('Sala secreta') && !r.text.includes(owner.id), r.text);
  }
  assert.deepEqual((await app.call(`/api/rooms/${R}/mod-access`, { cookie: stranger.cookie })).json, { allowed: false });
});

test('las cabeceras internas falsificadas no dan acceso', async () => {
  const headers = { 'X-Session-Uid': owner.id, 'X-Verified-Email': expert.email };
  assert.equal((await app.connect(R, { headers })).status, 401);
  assert.equal((await app.connect(R, { token: T.modToken, headers })).status, 403);
  assert.equal((await app.call(`/api/rooms/${R}/auth`, { headers })).status, 401);
});

test('rechaza un WebSocket abierto desde otra web', async () => {
  assert.equal((await app.connect(R, { cookie: owner.cookie, headers: { Origin: 'https://evil.example' } })).status, 403);
});

test('código de sala: correcto entra, y tras 5 fallos se bloquea', async () => {
  const tryCode = (u, code) => app.call(`/api/rooms/${R}/mod-join`, { method: 'POST', cookie: u.cookie, body: { code } });
  assert.equal((await tryCode(stranger, T.modCode)).status, 403);
  assert.equal((await tryCode(expert, T.modCode)).json.modToken, T.modToken);
  for (let i = 0; i < 5; i++) assert.equal((await tryCode(beginner, `ZZZZ1${i}`)).status, 401);
  assert.equal((await tryCode(beginner, T.modCode)).status, 429);
});

test('mod básico: todo va a la cola', async () => {
  assert.equal((await text(beginner)).json.queued, true);
  for (const f of ['png', 'gif', 'mp4']) assert.equal((await up(beginner, files[f])).json.queued, true, f);
});

test('mod medio: fotos y textos directos, GIF a la cola, vídeo no', async () => {
  assert.equal((await text(medium)).json.queued, false);
  assert.equal((await up(medium, files.png)).json.queued, false);
  assert.equal((await up(medium, files.webp)).json.queued, false);
  assert.equal((await up(medium, files.gif)).json.queued, true);
  assert.equal((await up(medium, files.mp4)).status, 403);
});

test('mod medio: una imagen animada en WebP o PNG va a la cola igual que un GIF', async () => {
  assert.equal((await up(medium, files.animatedWebp)).json.queued, true, 'webp');
  assert.equal((await up(medium, files.animatedPng)).json.queued, true, 'png');
});

test('mod experto: todo directo', async () => {
  for (const f of ['png', 'gif', 'mp4', 'animatedWebp']) assert.equal((await up(expert, files[f])).json.queued, false, f);
});

test('un mod básico no puede aprobarse, ascenderse ni tocar el tablero', async () => {
  await live();
  const id = (await text(beginner)).json.item.id;
  const s = await join(beginner);
  await admin.flush();
  const seen = admin.msgs.length;
  for (const m of [
    { type: 'queue:approve', id }, { type: 'mods:set_level', email: beginner.email, level: 'modexpert' }, { type: 'stage:text', text: 'x' },
    { type: 'widget:add', code: '<b>x</b>' }, { type: 'room:panic' }, { type: 'room:clear_tray' }, { type: 'room:settings', settings: { chat: { enabled: true } } },
  ]) s.send(m);
  await s.flush();
  await admin.flush();
  assert.deepEqual(admin.msgs.slice(seen).map((m) => m.type).filter((t) => t !== 'pong' && t !== 'presence'), []);
});

test('mover cosas en directo exige «Mods en vivo»', async () => {
  const s = await join(expert);
  s.send({ type: 'stage:text', text: 'antes' });
  await s.flush();
  assert.ok(!s.msgs.some((m) => m.type === 'stage:added'));
  await live();
  s.send({ type: 'stage:text', text: 'después' });
  assert.equal((await s.next('stage:added')).item.text, 'después');
});

test('cada mod borra solo lo suyo; el experto, todo', async () => {
  const fromMedium = (await text(medium)).json.item.id;
  const fromExpert = (await text(expert)).json.item.id;
  const [m, e] = [await join(medium), await join(expert)];
  m.send({ type: 'tray:remove', id: fromExpert });
  await m.flush();
  assert.ok(!m.msgs.some((x) => x.type === 'tray:removed'));
  m.send({ type: 'tray:remove', id: fromMedium });
  await m.next('tray:removed', (x) => x.id === fromMedium);
  const other = (await text(medium)).json.item.id;
  e.send({ type: 'tray:remove', id: other });
  await e.next('tray:removed', (x) => x.id === other);
});

test('un mod solo ve y retira sus propios envíos pendientes', async () => {
  const id = (await text(beginner)).json.item.id;
  const [b, e] = [await join(beginner), await join(expert)];
  assert.deepEqual(b.msgs[0].myPending.map((i) => i.id), [id]);
  assert.deepEqual([e.msgs[0].myPending, e.msgs[0].queue], [[], []]);
  e.send({ type: 'queue:withdraw', id });
  await e.flush();
  assert.ok(!admin.msgs.some((m) => m.type === 'queue:removed'));
  b.send({ type: 'queue:withdraw', id });
  await admin.next('queue:removed', (m) => m.id === id);
});

test('cambiar el nivel de un mod se aplica al instante', async () => {
  await live();
  const s = await join(expert);
  admin.send({ type: 'mods:set_level', email: expert.email, level: 'modbeginner' });
  assert.equal((await s.next('mod:level')).modLevel, 'modbeginner');
  s.send({ type: 'stage:text', text: 'x' });
  await s.flush();
  assert.ok(!s.msgs.some((m) => m.type === 'stage:added'));
  assert.equal((await text(expert)).json.queued, true);
});

test('expulsar a un mod lo desconecta, no lo deja volver y quita la sala de su panel', async () => {
  await live();
  const s = await joinStubborn(expert); // even a tampered client that ignores the close must be out
  const rooms = async () => (await app.me(expert.cookie)).modRooms.map((r) => r.id);
  assert.ok((await rooms()).includes(R));
  admin.send({ type: 'mods:remove', email: expert.email });
  await admin.next('mods:list', (m) => m.allowedMods.length === 2);
  await admin.flush();
  assert.equal(s.closeCode(), 4003);
  await assertIgnored(s);
  assert.equal((await join(expert)).status, 403);
  assert.equal((await up(expert, files.png)).status, 403);
  assert.ok(!(await rooms()).includes(R));
});

test('rotar el enlace de mod desconecta y anula el enlace anterior', async () => {
  await live();
  const s = await joinStubborn(expert);
  const r = await app.call(`/api/rooms/${R}/tokens/regenerate`, { method: 'POST', cookie: owner.cookie, body: { target: 'modToken' } });
  assert.notEqual(r.json.tokens.modToken, T.modToken);
  await admin.flush();
  assert.equal(s.closeCode(), 4001);
  await assertIgnored(s);
  assert.equal((await join(expert)).status, 401);
});

test('ni un mod ni el panel de OBS pueden rotar enlaces, añadir mods o borrar la sala', async () => {
  for (const [cookie, adminToken] of [[expert.cookie, T.modToken], [null, T.dockToken]])
    assert.equal((await app.call(`/api/rooms/${R}/tokens/regenerate`, { method: 'POST', cookie, body: { adminToken, target: 'modToken' } })).status, 403);
  const dock = await app.connect(R, { token: T.dockToken });
  dock.send({ type: 'mods:add', email: stranger.email, level: 'modexpert' });
  await dock.flush();
  assert.equal((await join(stranger)).status, 403);
  await app.call(`/api/rooms/${R}`, { method: 'DELETE', cookie: expert.cookie });
  assert.equal((await app.call(`/api/rooms/${R}/auth`, { cookie: owner.cookie })).status, 200);
});

test('el overlay de OBS solo recibe lo que se ve en el directo', async () => {
  const ov = await app.connect(R, { token: T.overlayToken });
  assert.deepEqual([ov.msgs[0].tray, ov.msgs[0].allowedMods, ov.msgs[0].queue], [[], [], []]);
  await text(expert);
  const e = await join(expert);
  e.send({ type: 'widget:add', code: '<b>sin publicar</b>', autoSpawn: false });
  await admin.next('tray:added', (m) => m.item.kind === 'widget');
  ov.send({ type: 'room:panic' });
  await ov.flush();
  assert.ok(!ov.msgs.some((m) => m.type.startsWith('tray:')), 'le llegan cosas de la bandeja');
  assert.ok(!admin.msgs.some((m) => m.type === 'room:panic'));
});

test('si la cola se llena, el streamer se entera del envío descartado', async () => {
  const second = await app.login('basico2@example.com');
  admin.send({ type: 'mods:add', email: second.email, level: 'modbeginner' });
  await admin.next('mods:list', (m) => m.allowedMods.length === 4);
  const first = (await text(beginner)).json.item.id;
  for (let i = 0; i < 20; i++) await text(beginner);
  for (let i = 0; i < 20; i++) await text(second);
  await admin.flush();
  assert.ok(admin.msgs.some((m) => m.type === 'queue:removed' && m.id === first));
});

test('aprobar envíos respeta el máximo de 60 elementos en la bandeja', async () => {
  for (let i = 0; i < 30; i++) { assert.equal((await text(owner, 'a', '')).status, 200); assert.equal((await text(expert)).status, 200); }
  const id = (await text(beginner)).json.item.id;
  admin.send({ type: 'queue:approve', id, spawn: false });
  await admin.next('tray:added', (m) => m.item.id === id);
  assert.equal((await join(expert)).msgs[0].tray.length, 60);
});

test('si el dueño deja de pagar, sus mods pierden el acceso en directo', async () => {
  await app.webhook(app.subEvent(owner.id, 'canceled'));
  assert.equal((await join(expert)).status, 429);
});
