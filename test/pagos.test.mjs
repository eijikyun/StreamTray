import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FOUNDER, VIP, startApp } from './helpers.mjs';

let app, n = 0;
before(async () => { app = await startApp(); });
after(() => app.stop());
const newUser = () => app.login(`cliente${++n}@example.com`);
const plan = async (u) => (await app.me(u.cookie)).user.plan;

test('rechaza webhooks sin firma, con firma falsa, con otro secreto o antiguos', async () => {
  const u = await newUser();
  const ev = app.subEvent(u.id, 'active');
  for (const opts of [{ signature: null }, { signature: ({ ts }) => `ts=${ts};h1=${'0'.repeat(64)}` }, { secret: 'otro' }, { ageSec: 600 }, { ageSec: -600 }]) {
    assert.equal((await app.webhook(ev, opts)).status, 401);
  }
  assert.equal(await plan(u), 'none');
});

test('acepta la firma cuando Paddle manda varias h1 al rotar el secreto', async () => {
  const bad = '0'.repeat(64);
  for (const signature of [({ ts, h1 }) => `ts=${ts};h1=${h1};h1=${bad}`, ({ ts, h1 }) => `ts=${ts};h1=${bad};h1=${h1}`]) {
    const u = await newUser();
    assert.equal((await app.webhook(app.subEvent(u.id, 'active'), { signature })).status, 200);
    assert.equal(await plan(u), 'pro');
  }
});

test('un cuerpo firmado que no es un evento válido da 400, no 500', async () => {
  for (const raw of ['esto no es json', 'null', '[]']) assert.equal((await app.webhook(raw)).status, 400, raw);
});

for (const status of ['active', 'trialing']) {
  test(`el estado ${status} activa Pro y permite crear salas`, async () => {
    const u = await newUser();
    await app.webhook(app.subEvent(u.id, status, { type: 'subscription.created' }));
    assert.equal(await plan(u), 'pro');
    await app.createRoom(u);
  });
}

for (const status of ['paused', 'past_due', 'canceled']) {
  test(`el estado ${status} quita Pro`, async () => {
    const u = await app.makePro(await newUser());
    await app.webhook(app.subEvent(u.id, status));
    assert.equal(await plan(u), 'none');
  });
}

test('cancelar a final de periodo mantiene Pro hasta que Paddle avisa', async () => {
  const u = await app.makePro(await newUser());
  await app.webhook(app.subEvent(u.id, 'active', { type: 'subscription.updated', scheduled_change: { action: 'cancel' } }));
  assert.equal(await plan(u), 'pro');
});

test('un evento repetido se ignora', async () => {
  const u = await newUser();
  const ev = app.subEvent(u.id, 'active', { at: 1 });
  await app.webhook(ev);
  await app.webhook(app.subEvent(u.id, 'canceled', { at: 5 }));
  const again = await app.webhook(ev);
  assert.equal(again.status, 200);
  assert.equal(await plan(u), 'none');
});

test('un evento atrasado no pisa uno más nuevo', async () => {
  const u = await newUser();
  await app.webhook(app.subEvent(u.id, 'canceled', { at: 100 }));
  await app.webhook(app.subEvent(u.id, 'active', { at: 50 }));
  assert.equal(await plan(u), 'none');
});

test('cancelar una suscripción antigua no quita Pro si hay otra activa', async () => {
  const u = await newUser();
  await app.webhook(app.subEvent(u.id, 'active', { sub: 'sub_mensual', at: 1 }));
  await app.webhook(app.subEvent(u.id, 'active', { sub: 'sub_anual', at: 2 }));
  await app.webhook(app.subEvent(u.id, 'canceled', { sub: 'sub_mensual', at: 3 }));
  assert.equal(await plan(u), 'pro');
  await app.webhook(app.subEvent(u.id, 'canceled', { sub: 'sub_anual', at: 4 }));
  assert.equal(await plan(u), 'none');
});

test('el orden se compara por suscripción, no entre suscripciones distintas', async () => {
  const u = await newUser();
  await app.webhook(app.subEvent(u.id, 'canceled', { sub: 'sub_vieja', at: 100 }));
  await app.webhook(app.subEvent(u.id, 'active', { sub: 'sub_nueva', at: 90 }));
  assert.equal(await plan(u), 'pro');
});

test('un pago que no se puede aplicar no responde 200, para que Paddle reintente', async () => {
  for (const id of ['usr-no-existe', 'id/raro']) {
    const r = await app.webhook(app.subEvent(id, 'active'));
    assert.ok(r.status >= 500, `${id}: ${r.status}`);
  }
});

test('los pagos sueltos (transaction.*) no cambian el plan', async () => {
  const u = await newUser();
  const r = await app.webhook({ ...app.subEvent(u.id, 'active'), event_type: 'transaction.completed' });
  assert.equal(r.json.ignored, true);
  assert.equal(await plan(u), 'none');
});

test('una cancelación no quita el plan a fundador ni VIP', async () => {
  for (const [email, expected] of [[FOUNDER, 'founder'], [VIP, 'pro']]) {
    const u = await app.login(email);
    await app.webhook(app.subEvent(u.id, 'canceled'));
    assert.equal(await plan(u), expected);
  }
});

test('solo se guardan enlaces de gestión de paddle.com con https', async () => {
  const links = async (update_payment_method) => {
    const u = await newUser();
    await app.webhook(app.subEvent(u.id, 'active', { management_urls: { update_payment_method } }));
    return (await app.me(u.cookie)).user.billingManageUrl;
  };
  const good = 'https://buyer-portal.paddle.com/x';
  assert.equal(await links(good), good);
  for (const bad of ['https://paddle.com.evil.example/x', 'http://buyer-portal.paddle.com/x', 'javascript:alert(1)']) assert.equal(await links(bad), null);
});

test('el checkout pide login y la configuración no filtra el secreto', async () => {
  const r = await app.call('/api/billing/checkout?cycle=yearly');
  assert.ok(r.location.includes('/api/auth/google?returnTo=') && r.location.includes('yearly'));
  const cfg = await app.call('/api/billing/config');
  assert.equal(cfg.json.enabled, false);
  assert.ok(!cfg.text.includes('secret'));
});

test('sin secreto configurado el webhook queda cerrado', async () => {
  const closed = await startApp({ PADDLE_WEBHOOK_SECRET: '' });
  try { assert.equal((await closed.webhook({})).status, 503); } finally { await closed.stop(); }
});
