import { GIF_CSP_SOURCES } from './security/gif-links';
import { YOUTUBE_FRAME_ORIGIN, YOUTUBE_THUMB_ORIGIN } from './security/youtube';
import { AccountRegistry } from './account-registry';
import { StreamRoom } from './room';
import { handleApiRequest } from './routes/api';
import { getRegistryStub, handleAuthRequest } from './routes/auth';
import { handleBillingRequest } from './routes/billing';
import { getSessionUserId } from './security/session';
import { securityHeaders } from './security/validation';
import { SESSION_UID_HEADER, type Env } from './types';

export { StreamRoom, AccountRegistry };

/**
 * Content-Security-Policy for HTML pages. Scripts only from our own files (no inline JS, no eval),
 * so an injected <script> or onerror= can't run. Inline styles stay allowed (many style="" attributes).
 */
function pageCsp(url: URL): string {
  const wsOrigin = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`;
  return [
    "default-src 'self'",
    "script-src 'self' https://cdn.paddle.com https://sandbox-cdn.paddle.com https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.paddle.com https://sandbox-cdn.paddle.com",
    "font-src 'self' https://fonts.gstatic.com",
    `img-src 'self' data: blob: https://*.googleusercontent.com ${GIF_CSP_SOURCES} ${YOUTUBE_THUMB_ORIGIN} https://*.paddle.com`,
    "media-src 'self' blob:",
    `connect-src 'self' ${wsOrigin} https://*.paddle.com https://cloudflareinsights.com wss://irc-ws.chat.twitch.tv`,
    `frame-src 'self' ${YOUTUBE_FRAME_ORIGIN} https://buy.paddle.com https://sandbox-buy.paddle.com https://checkout.paddle.com https://sandbox-checkout.paddle.com`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    ...(url.protocol === 'https:' ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const isHttps = url.protocol === 'https:';

    // Plain http -> https (except local development on localhost or an IP)
    if (!isHttps && !/^(localhost|[\d.]+|\[.*\])$/.test(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 308);
    }

    // 1. Real-time WebSocket upgrade -> Durable Object room
    // Always resolve verified email server-side from the signed HttpOnly session cookie (anti-spoofing)
    const wsMatch = pathname.match(/^\/ws\/([a-z0-9-]{4,32})$/i);
    if (wsMatch) {
      const roomId = wsMatch[1];
      // The session cookie now grants admin to the room owner: refuse sockets opened from other sites
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const headers = new Headers(request.headers);
      headers.delete('X-Verified-Email');
      headers.delete(SESSION_UID_HEADER);

      const uid = await getSessionUserId(request, env);
      if (uid) {
        headers.set(SESSION_UID_HEADER, uid);
        const reg = getRegistryStub(env);
        const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
        if (uRes.ok) {
          const uData = (await uRes.json()) as { user?: { email?: string } };
          if (uData.user?.email) {
            headers.set('X-Verified-Email', uData.user.email.toLowerCase());
          }
        }
      }

      const id = env.STREAM_ROOM.idFromName(roomId);
      const forwarded = new Request(request.url, { method: request.method, headers });
      return env.STREAM_ROOM.get(id).fetch(forwarded);
    }

    // 2. Auth API routes (/api/auth/*)
    if (pathname.startsWith('/api/auth/')) {
      const authRes = await handleAuthRequest(request, env);
      if (authRes) return authRes;
      return Response.json({ error: 'Not found' }, { status: 404, headers: securityHeaders(isHttps) });
    }

    // 3. Billing API routes (/api/billing/*)
    if (pathname.startsWith('/api/billing/')) {
      const billRes = await handleBillingRequest(request, env);
      if (billRes) return billRes;
      return Response.json({ error: 'Not found' }, { status: 404, headers: securityHeaders(isHttps) });
    }

    // 4. Modular HTTP API routes (/api/*)
    if (pathname.startsWith('/api/')) {
      const apiRes = await handleApiRequest(request, env);
      if (apiRes) return apiRes;
      return Response.json({ error: 'Not found' }, { status: 404, headers: securityHeaders(isHttps) });
    }

    // 5. Pages (the assets binding maps /studio to studio.html by itself) with hardened headers
    const assetRes = await env.ASSETS.fetch(request);
    const outHeaders = new Headers(assetRes.headers);
    for (const [k, v] of Object.entries(securityHeaders(isHttps))) {
      if (!outHeaders.has(k)) outHeaders.set(k, v);
    }
    if ((outHeaders.get('Content-Type') || '').includes('text/html')) {
      outHeaders.set('Content-Security-Policy', pageCsp(url));
    }
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers: outHeaders,
    });
  },
};
