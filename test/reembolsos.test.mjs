import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { VIP, paddle, startApp } from './helpers.mjs';

let app, u, n = 0;
before(async () => { app = await startApp({ PADDLE_API_KEY: 'local-test-api-key' }); });
after(() => app.stop());
beforeEach(async () => { paddle.calls = []; paddle.status = 200; u = await app.makePro(await app.login(`cliente${++n}@example.com`)); });
const plan = async (x = u) => (await app.me(x.cookie)).user.plan;
const period = (at) => ({ current_billing_period: { starts_at: new Date(Date.now() + at * 1000).toISOString() } });

for (const event of ['created', 'updated']) {
  test(`un reembolso completo aprobado (adjustment.${event}) quita Pro y cancela la suscripción`, async () => {
    assert.equal((await app.webhook(app.adjustment(u, { event }))).status, 200);
    assert.equal(await plan(), 'none');
    assert.deepEqual(paddle.calls, [{
      url: `POST https://api.paddle.com/subscriptions/sub_${u.id}/cancel`,
      auth: 'Bearer local-test-api-key',
      body: { effective_from: 'immediately' },
    }]);
  });
}

test('un reembolso de todos los artículos cuenta como completo', async () => {
  await app.webhook(app.adjustment(u, { type: 'partial', items: [{ type: 'full' }] }));
  assert.equal(await plan(), 'none');
});

test('pendiente, rechazado, parcial, crédito o aviso de disputa no quitan Pro', async () => {
  for (const a of [{ status: 'pending_approval' }, { status: 'rejected' }, { type: 'partial' }, { action: 'credit' }, { action: 'chargeback_warning' }]) {
    assert.equal((await app.webhook(app.adjustment(u, a))).status, 200);
    assert.equal(await plan(), 'pro', JSON.stringify(a));
  }
  assert.equal(paddle.calls.length, 0);
});

test('tras reembolsar, otro aviso del mismo periodo no devuelve Pro', async () => {
  await app.webhook(app.subEvent(u.id, 'active', { at: 100, ...period(-60) }));
  await app.webhook(app.adjustment(u, { at: 200 }));
  await app.webhook(app.subEvent(u.id, 'active', { type: 'subscription.updated', at: 300, ...period(-60) }));
  assert.equal(await plan(), 'none');
});

test('si se vuelve a cobrar un periodo nuevo, vuelve Pro', async () => {
  await app.webhook(app.adjustment(u, { at: 200 }));
  await app.webhook(app.subEvent(u.id, 'active', { at: 400, ...period(390) }));
  assert.equal(await plan(), 'pro');
});

test('un reembolso que llega después de renovar no quita el periodo nuevo', async () => {
  await app.webhook(app.subEvent(u.id, 'active', { at: 400, ...period(390) }));
  await app.webhook(app.adjustment(u, { at: 200 }));
  assert.equal(await plan(), 'pro');
  assert.equal(paddle.calls.length, 0);
});

test('reembolsar una suscripción no toca otra que sigue pagada', async () => {
  await app.webhook(app.subEvent(u.id, 'active', { sub: `anual_${u.id}` }));
  await app.webhook(app.adjustment(u));
  assert.equal(await plan(), 'pro');
  assert.equal(paddle.calls.length, 1);
});

test('una disputa quita Pro sin cancelar, y si se gana lo devuelve', async () => {
  await app.webhook(app.adjustment(u, { action: 'chargeback', at: 200 }));
  assert.equal(await plan(), 'none');
  await app.webhook(app.adjustment(u, { action: 'chargeback_reverse', at: 300 }));
  assert.equal(await plan(), 'pro');
  await app.webhook(app.adjustment(u, { action: 'chargeback', at: 200 })); // old event delivered again
  assert.equal(await plan(), 'pro');
  assert.equal(paddle.calls.length, 0);
});

test('si Paddle no acepta la cancelación, Pro se quita y el aviso se reintenta', async () => {
  const ev = app.adjustment(u);
  paddle.status = 500;
  assert.equal((await app.webhook(ev)).status, 500);
  assert.equal(await plan(), 'none');
  paddle.status = 200;
  assert.equal((await app.webhook(ev)).status, 200);
  assert.equal(paddle.calls.length, 2);
});

test('no se cancela otra vez una suscripción ya cancelada', async () => {
  await app.webhook(app.subEvent(u.id, 'canceled'));
  assert.equal((await app.webhook(app.adjustment(u))).status, 200);
  assert.equal(paddle.calls.length, 0);
});

test('un reembolso de una suscripción desconocida se reintenta; sin suscripción se ignora', async () => {
  assert.equal((await app.webhook(app.adjustment(u, { sub: 'sub_desconocida' }))).status, 500);
  assert.equal((await app.webhook(app.adjustment(u, { sub: null }))).json.ignored, true);
});

test('un reembolso no quita el plan a una cuenta VIP', async () => {
  const vip = await app.makePro(await app.login(VIP));
  await app.webhook(app.adjustment(vip));
  assert.equal(await plan(vip), 'pro');
});

test('sin PADDLE_API_KEY se quita Pro y se avisa de que falta cancelar a mano', async () => {
  const other = await startApp();
  try {
    const x = await other.makePro(await other.login('a@example.com'));
    const r = await other.webhook(other.adjustment(x));
    assert.deepEqual([r.status, r.json.cancelManually], [200, true]);
    assert.equal((await other.me(x.cookie)).user.plan, 'none');
    assert.equal(paddle.calls.length, 0);
  } finally { await other.stop(); }
});
