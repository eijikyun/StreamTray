// Runs the real Worker (src/index.ts) in a local runtime with Google replaced by a fake one.
// Nothing leaves this computer and every test file gets its own empty database.
import { createHmac } from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from 'miniflare';

export const ORIGIN = 'https://app.test';
export const WEBHOOK_SECRET = 'local-test-webhook-secret';
export const FOUNDER = 'founder@example.com';
export const VIP = 'vip@example.com';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fake Google: the OAuth `code` is the email that signs in. Tests can break it through `google`. */
export const google = { fail: null, verified: true, lastTokenRequest: null };

/** Fake Paddle API: records what the app asks for. `status` is what it answers. */
export const paddle = { calls: [], status: 200 };

async function outbound(req) {
  const url = new URL(req.url);
  if (url.hostname.endsWith('api.paddle.com')) {
    paddle.calls.push({ url: `${req.method} ${url.href}`, auth: req.headers.get('authorization'), body: await req.json() });
    return MfResponse.json({}, { status: paddle.status });
  }
  if (url.href === 'https://oauth2.googleapis.com/token') {
    if (google.fail === 'token-network') throw new Error('network down');
    if (google.fail === 'token-html') return new MfResponse('<html>oops</html>');
    const form = new URLSearchParams(await req.text());
    google.lastTokenRequest = form;
    if (google.fail === 'token-400') return new MfResponse('{}', { status: 400 });
    return MfResponse.json({ access_token: form.get('code') });
  }
  if (url.href === 'https://www.googleapis.com/oauth2/v3/userinfo') {
    const email = req.headers.get('authorization').replace('Bearer ', '');
    return MfResponse.json({ sub: `g-${email.toLowerCase()}`, email, email_verified: google.verified, name: email.split('@')[0] });
  }
  return new MfResponse('blocked by tests', { status: 599 });
}

/** `src` and `persist` are only needed to test an upgrade from an older version of the code. */
export async function startApp(extraBindings = {}, { src = new URL('../src/index.ts', import.meta.url), persist } = {}) {
  const out = await build({
    entryPoints: [fileURLToPath(src)],
    bundle: true, write: false, format: 'esm', target: 'es2022', external: ['cloudflare:workers'],
  });
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    modules: true,
    script: out.outputFiles[0].text,
    compatibilityDate: '2025-04-01',
    durableObjects: {
      STREAM_ROOM: { className: 'StreamRoom', useSQLite: true },
      ACCOUNT_REGISTRY: { className: 'AccountRegistry', useSQLite: true },
    },
    serviceBindings: { ASSETS: () => new MfResponse('page') },
    bindings: {
      GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
      SESSION_SECRET: 'local-test-only-session-secret', PADDLE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      FOUNDER_EMAILS: FOUNDER, VIP_EMAILS: VIP, ...extraBindings,
    },
    outboundService: outbound,
  }), ...(persist ? { resourcePersistencePath: persist } : {}) });
  const local = await mf.ready;

  async function call(path, { method = 'GET', cookie, body, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = body;
    if (body && typeof body === 'object') { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await mf.dispatchFetch(ORIGIN + path, { method, headers: h, body: payload, redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, location: res.headers.get('location'), setCookies: res.headers.getSetCookie(), text, json };
  }

  const cookieFrom = (r, name) => r.setCookies.find((c) => c.startsWith(`${name}=`))?.split(';')[0];

  /** First half of the login: returns Google's URL and the temporary cookie. */
  async function beginLogin(returnTo) {
    const r = await call(`/api/auth/google${returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`}`);
    return { res: r, google: new URL(r.location), cookie: cookieFrom(r, 'ss_oauth_tmp') };
  }

  async function finishLogin(email, start) {
    const r = await call(`/api/auth/google/callback?code=${encodeURIComponent(email)}&state=${start.google.searchParams.get('state')}`, { cookie: start.cookie });
    return { res: r, cookie: cookieFrom(r, 'ss_session') };
  }

  /** Full login. Returns { email, cookie, id }. */
  async function login(email) {
    const { cookie } = await finishLogin(email, await beginLogin());
    const { user } = await me(cookie);
    return { email, cookie, id: user.id };
  }

  const me = async (cookie) => (await call('/api/auth/me', { cookie })).json;

  /** Sends a webhook signed like Paddle does. */
  function webhook(payload, { secret = WEBHOOK_SECRET, ageSec = 0, signature } = {}) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000) - ageSec;
    const h1 = createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex');
    const sig = signature === undefined ? `ts=${ts};h1=${h1}` : signature === null ? '' : signature({ ts, h1 });
    return call('/api/billing/webhook', { method: 'POST', body: raw, headers: sig ? { 'Paddle-Signature': sig } : {} });
  }

  let seq = 0;
  /** A subscription event; `at` is seconds relative to now. */
  function subEvent(userId, status, { sub = `sub_${userId}`, type, at = seq + 1, eventId, ...data } = {}) {
    seq++;
    return {
      event_id: eventId ?? `evt_${seq}`,
      event_type: type ?? `subscription.${status === 'active' ? 'activated' : status}`,
      occurred_at: new Date(Date.now() + at * 1000).toISOString(),
      data: { id: sub, customer_id: 'ctm_1', status, custom_data: { user_id: userId }, ...data },
    };
  }

  /** An adjustment (refund, chargeback...) as Paddle sends it: it has no user, only the subscription. */
  function adjustment(user, { action = 'refund', status = 'approved', type = 'full', items = [{ type }], sub = `sub_${user.id}`, event = 'updated', at = seq + 1 } = {}) {
    seq++;
    return {
      event_id: `evt_${seq}`,
      event_type: `adjustment.${event}`,
      occurred_at: new Date(Date.now() + at * 1000).toISOString(),
      data: { id: `adj_${seq}`, action, status, type, items, subscription_id: sub, transaction_id: 'txn_1', customer_id: 'ctm_1' },
    };
  }

  const makePro = async (user) => { await webhook(subEvent(user.id, 'active')); return user; };

  async function createRoom(owner, title = 'Sala secreta') {
    const r = await call('/api/rooms', { method: 'POST', cookie: owner.cookie, body: { title } });
    if (r.status !== 200) throw new Error(`createRoom: ${r.status} ${r.text}`);
    return r.json;
  }

  /** Opens a room socket. On success returns { status: 101, msgs, send, next, close }. */
  async function connect(roomId, { token = '', cookie, headers = {} } = {}) {
    const res = await mf.dispatchFetch(`${ORIGIN}/ws/${roomId}?token=${token}`, {
      headers: { Upgrade: 'websocket', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    });
    if (!res.webSocket) return { status: res.status, text: await res.text() };
    const ws = res.webSocket;
    const s = {
      status: 101, msgs: [], closed: null,
      send: (o) => ws.send(JSON.stringify(o)),
      /** Waits for a message of this type (also looks at the ones already received). */
      async next(type, test = () => true, ms = 3000) {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
          const m = s.msgs.find((x) => x.type === type && test(x));
          if (m) return m;
        }
        throw new Error(`no "${type}" message arrived`);
      },
      /** Resolves once everything sent before it was handled. */
      async flush() { const n = s.msgs.filter((x) => x.type === 'pong').length; s.send({ type: 'ping' }); for (let i = 0; i < 300 && s.msgs.filter((x) => x.type === 'pong').length === n; i++) await sleep(10); await sleep(50); },
      close: () => ws.close(),
    };
    ws.addEventListener('message', (e) => s.msgs.push(JSON.parse(e.data)));
    ws.addEventListener('close', (e) => { s.closed = e.code; });
    ws.accept();
    await s.next('sync');
    return s;
  }

  /**
   * A tampered client over plain TCP: it ignores the server's close frame and keeps the socket open.
   * `closeCode()` is the code the server sent, if any.
   */
  async function connectStubborn(roomId, { token, cookie }) {
    let got = Buffer.alloc(0);
    const sock = net.connect(local.port, local.hostname);
    sock.on('data', (d) => { got = Buffer.concat([got, d]); });
    sock.on('error', () => {});
    sock.write(`GET /ws/${roomId}?token=${token} HTTP/1.1\r\nHost: ${local.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookie}\r\n\r\n`);
    for (let i = 0; i < 300 && !got.includes('"type":"sync"'); i++) await sleep(10);
    if (!got.includes('"type":"sync"')) throw new Error('stubborn client could not connect');
    return {
      send(o) {
        const data = Buffer.from(JSON.stringify(o)), mask = [1, 2, 3, 4]; // under 126 bytes
        sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | data.length, ...mask]), data.map((b, i) => b ^ mask[i % 4])]));
      },
      closeCode() {
        for (let i = 0; i < got.length - 3; i++) if (got[i] === 0x88 && got.readUInt16BE(i + 2) >= 4000 && got.readUInt16BE(i + 2) < 4100) return got.readUInt16BE(i + 2);
        return null;
      },
      close: () => sock.destroy(),
    };
  }

  async function upload(roomId, { token = '', cookie, bytes, type, autoSpawn = false }) {
    const boundary = 'testboundary';
    const part = (n, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
    const body = Buffer.concat([
      Buffer.from(part('token', token) + part('autoSpawn', autoSpawn) + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await mf.dispatchFetch(`${ORIGIN}/api/rooms/${roomId}/upload`, {
      method: 'POST', body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, ...(cookie ? { Cookie: cookie } : {}) },
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  }

  return { mf, call, beginLogin, finishLogin, login, me, webhook, subEvent, adjustment, makePro, createRoom, connect, connectStubborn, upload, stop: () => mf.dispose() };
}

const pad = (head, n = 64) => Buffer.concat([Buffer.from(head), Buffer.alloc(n)]);
export const files = {
  png: { type: 'image/png', bytes: pad([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]) },
  gif: { type: 'image/gif', bytes: pad('GIF89a') },
  mp4: { type: 'video/mp4', bytes: pad([0, 0, 0, 24, ...Buffer.from('ftypisom')]) },
  webp: { type: 'image/webp', bytes: pad([...Buffer.from('RIFF'), 80, 0, 0, 0, ...Buffer.from('WEBPVP8 ')]) },
  // VP8X header with the animation flag (0x02)
  animatedWebp: { type: 'image/webp', bytes: pad([...Buffer.from('RIFF'), 80, 0, 0, 0, ...Buffer.from('WEBPVP8X'), 10, 0, 0, 0, 0x02]) },
  // PNG whose first chunk after IHDR is acTL (animated PNG)
  animatedPng: { type: 'image/png', bytes: pad([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, ...Buffer.from('IHDR'), ...Buffer.alloc(17), 0, 0, 0, 8, ...Buffer.from('acTL')]) },
};
