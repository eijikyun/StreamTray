import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { FOUNDER, ORIGIN, VIP, google, startApp } from './helpers.mjs';

let app;
before(async () => { app = await startApp(); });
after(() => app.stop());
afterEach(() => { google.fail = null; google.verified = true; });

test('empieza el login con PKCE, state y una cookie temporal protegida', async () => {
  const { res, google: url } = await app.beginLogin();
  assert.equal(res.status, 302);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/api/auth/google/callback`);
  assert.ok(url.searchParams.get('state').length >= 32);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(res.setCookies[0].includes(flag), flag);
});

test('un login correcto crea la sesión y lleva al panel', async () => {
  const { res, cookie } = await app.finishLogin('ana@example.com', await app.beginLogin());
  assert.equal(res.location, `${ORIGIN}/dashboard`);
  const session = res.setCookies.find((c) => c.startsWith('ss_session='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(session.includes(flag), flag);
  assert.ok(google.lastTokenRequest.get('code_verifier').length >= 43);
  const me = await app.me(cookie);
  assert.equal(me.user.email, 'ana@example.com');
  assert.equal(me.user.plan, 'none');
});

test('entrar dos veces con el mismo Google no duplica la cuenta', async () => {
  assert.equal((await app.login('rep@example.com')).id, (await app.login('rep@example.com')).id);
});

test('rechaza un state que no coincide y un callback sin cookie', async () => {
  const start = await app.beginLogin();
  for (const r of [
    await app.call('/api/auth/google/callback?code=x@example.com&state=otro', { cookie: start.cookie }),
    await app.call(`/api/auth/google/callback?code=x@example.com&state=${start.google.searchParams.get('state')}`),
  ]) {
    assert.equal(r.location, `${ORIGIN}/?notice=auth_failed`);
    assert.ok(!r.setCookies.some((c) => c.startsWith('ss_session=')));
  }
});

test('rechaza un correo que Google no ha verificado', async () => {
  google.verified = false;
  const { res, cookie } = await app.finishLogin('sinverificar@example.com', await app.beginLogin());
  assert.equal(res.location, `${ORIGIN}/?notice=email_unverified`);
  assert.equal(cookie, undefined);
});

for (const fail of ['token-400', 'token-network', 'token-html']) {
  test(`si Google falla (${fail}) vuelve al inicio con un aviso, sin error 500`, async () => {
    google.fail = fail;
    const { res } = await app.finishLogin('ana@example.com', await app.beginLogin());
    assert.equal(res.status, 302);
    assert.equal(res.location, `${ORIGIN}/?notice=auth_failed`);
  });
}

test('returnTo vuelve a la página pedida', async () => {
  const { res } = await app.finishLogin('ana@example.com', await app.beginLogin('/studio?room=live-abc'));
  assert.equal(res.location, `${ORIGIN}/studio?room=live-abc`);
});

for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/x\r\nSet-Cookie: a=b']) {
  test(`returnTo peligroso no saca de la web ni rompe el login: ${JSON.stringify(bad)}`, async () => {
    const { res, cookie } = await app.finishLogin('ana@example.com', await app.beginLogin(bad));
    assert.equal(res.status, 302);
    assert.equal(new URL(res.location).origin, ORIGIN);
    assert.ok(cookie);
  });
}

test('cerrar sesión invalida también una cookie copiada', async () => {
  const u = await app.login('fuera@example.com');
  await app.call('/api/auth/logout', { method: 'POST', cookie: u.cookie });
  assert.equal((await app.me(u.cookie)).authenticated, false);
});

test('una cookie manipulada, inventada o mal codificada no entra ni da 500', async () => {
  const u = await app.login('firma@example.com');
  const forged = Buffer.from(JSON.stringify({ uid: u.id, sid: 'a'.repeat(48), exp: Date.now() + 1e6 })).toString('base64url');
  for (const cookie of [`${u.cookie.slice(0, -5)}AAAAA`, `ss_session=${forged}.AAAA`, 'ss_session=%E0']) {
    const r = await app.call('/api/auth/me', { cookie });
    assert.equal(r.status, 200);
    assert.equal(r.json.authenticated, false);
  }
});

test('las cuentas fundador y VIP reciben su plan por el correo, sin importar mayúsculas', async () => {
  assert.equal((await app.me((await app.login(FOUNDER.toUpperCase())).cookie)).user.plan, 'founder');
  assert.equal((await app.me((await app.login(VIP)).cookie)).user.plan, 'pro');
});

test('una cuenta nueva sin plan no puede crear salas ni activar la prueba', async () => {
  const u = await app.login('nueva@example.com');
  assert.equal((await app.call('/api/rooms', { method: 'POST', cookie: u.cookie, body: {} })).status, 403);
  assert.equal((await app.call('/api/auth/trial', { method: 'POST', cookie: u.cookie })).status, 403);
});

test('sin sesión no se pueden crear ni borrar salas', async () => {
  assert.equal((await app.call('/api/rooms', { method: 'POST', body: {} })).status, 401);
  assert.equal((await app.call('/api/rooms/live-abc', { method: 'DELETE' })).status, 401);
});
