import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ORIGIN, files, startApp } from './helpers.mjs';

let app, owner, room;
before(async () => {
  app = await startApp();
  owner = await app.makePro(await app.login('dueno@example.com'));
  room = await app.createRoom(owner);
});
after(() => app.stop());

test('http:// redirige a https://', async () => {
  const r = await app.mf.dispatchFetch(`${ORIGIN.replace('https', 'http')}/studio?room=a`, { redirect: 'manual' });
  assert.equal(r.status, 308);
  assert.equal(r.headers.get('location'), `${ORIGIN}/studio?room=a`);
});

test('una ruta de archivo mal codificada da 400', async () => {
  assert.equal((await app.call('/api/media/%E0')).status, 400);
});

test('el permiso de subida se comprueba antes de guardar el archivo', async () => {
  const r = await app.upload(room.roomId, { token: room.tokens.modToken, ...files.png });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /permiso para subir/); // rejected by the storage step, not afterwards by the tray
});

test('un archivo que no es lo que dice ser se rechaza', async () => {
  const r = await app.upload(room.roomId, { cookie: owner.cookie, type: 'image/png', bytes: Buffer.from('<script>alert(1)</script>') });
  assert.equal(r.status, 415);
});

test('máximo 20 widgets de código por persona y minuto', async () => {
  const s = await app.connect(room.roomId, { cookie: owner.cookie });
  for (let i = 0; i < 25; i++) s.send({ type: 'widget:add', code: '<b>x</b>', autoSpawn: false });
  await s.flush();
  assert.equal(s.msgs.filter((m) => m.type === 'tray:added').length, 20);
});
