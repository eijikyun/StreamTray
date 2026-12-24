import { generateToken, sanitizeDisplayName, securityHeaders } from '../security/validation';
import {
  OAUTH_COOKIE,
  SESSION_COOKIE,
  buildCookie,
  createPkcePair,
  createSession,
  getSessionUserId,
  parseCookies,
  revokeSession,
} from '../security/session';
import type { Env } from '../types';

export function getRegistryStub(env: Env) {
  return env.ACCOUNT_REGISTRY.get(env.ACCOUNT_REGISTRY.idFromName('global-registry'));
}

/** Page to open after login: always a path of this site, encoded so it is safe in a header. */
function safeReturnPath(raw: string | null | undefined, origin: string): string {
  if (!raw?.startsWith('/')) return '/dashboard';
  try {
    const u = new URL(raw, origin);
    return u.origin === origin ? u.pathname + u.search + u.hash : '/dashboard';
  } catch {
    return '/dashboard';
  }
}

export async function handleAuthRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const isHttps = url.protocol === 'https:';

  // 1. Current session info: GET /api/auth/me
  if (pathname === '/api/auth/me' && request.method === 'GET') {
    const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json(
        { authenticated: false, googleConfigured, user: null, rooms: [] },
        { headers: securityHeaders() }
      );
    }

    const reg = getRegistryStub(env);
    const res = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
    if (!res.ok) {
      return Response.json(
        { authenticated: false, googleConfigured, user: null, rooms: [] },
        { headers: securityHeaders() }
      );
    }
    const data = (await res.json()) as { user?: { email?: string }; rooms?: Array<{ id: string }> } & Record<string, unknown>;
    // Rooms where a streamer added this account as a mod (email verified by Google at login)
    let modRooms: unknown[] = [];
    if (data.user?.email) {
      const mr = await reg.fetch(`https://registry/mod-rooms?email=${encodeURIComponent(data.user.email)}`);
      if (mr.ok) {
        const own = new Set((data.rooms ?? []).map((r) => r.id));
        modRooms = ((await mr.json()) as { rooms: Array<{ id: string }> }).rooms.filter((r) => !own.has(r.id));
      }
    }
    return Response.json(
      { authenticated: true, googleConfigured, ...data, modRooms },
      { headers: securityHeaders() }
    );
  }

  // 2. Start Google OAuth 2.0 + PKCE: GET /api/auth/google
  if (pathname === '/api/auth/google' && request.method === 'GET') {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return Response.redirect(`${url.origin}/?notice=google_pending`, 302);
    }

    const state = generateToken(16);
    const { verifier, challenge } = await createPkcePair();
    const redirectUri = `${url.origin}/api/auth/google/callback`;
    const returnTo = safeReturnPath(url.searchParams.get('returnTo'), url.origin);

    const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    googleAuthUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
    googleAuthUrl.searchParams.set('redirect_uri', redirectUri);
    googleAuthUrl.searchParams.set('response_type', 'code');
    googleAuthUrl.searchParams.set('scope', 'openid email profile');
    googleAuthUrl.searchParams.set('state', state);
    googleAuthUrl.searchParams.set('code_challenge', challenge);
    googleAuthUrl.searchParams.set('code_challenge_method', 'S256');
    googleAuthUrl.searchParams.set('prompt', 'select_account');

    const tmpCookie = buildCookie(OAUTH_COOKIE, JSON.stringify({ state, verifier, returnTo }), 600, isHttps);
    return new Response(null, {
      status: 302,
      headers: {
        Location: googleAuthUrl.toString(),
        'Set-Cookie': tmpCookie,
      },
    });
  }

  // 3. Google OAuth callback: GET /api/auth/google/callback
  if (pathname === '/api/auth/google/callback' && request.method === 'GET') {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return Response.redirect(`${url.origin}/?notice=google_pending`, 302);
    }

    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookies = parseCookies(request);
    let stored: { state: string; verifier: string; returnTo?: string } | null = null;
    try {
      stored = cookies[OAUTH_COOKIE] ? JSON.parse(cookies[OAUTH_COOKIE]) : null;
    } catch {
      stored = null;
    }

    if (!code || !state || !stored || stored.state !== state) {
      return Response.redirect(`${url.origin}/?notice=auth_failed`, 302);
    }

    try {
      const redirectUri = `${url.origin}/api/auth/google/callback`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          code,
          code_verifier: stored.verifier,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
        }),
      });

      if (!tokenRes.ok) {
        return Response.redirect(`${url.origin}/?notice=auth_failed`, 302);
      }

      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        return Response.redirect(`${url.origin}/?notice=auth_failed`, 302);
      }

      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (!userInfoRes.ok) {
        return Response.redirect(`${url.origin}/?notice=auth_failed`, 302);
      }

      const profile = (await userInfoRes.json()) as {
        sub: string;
        email: string;
        email_verified?: boolean;
        name?: string;
        picture?: string;
      };

      // Plans (founder/VIP) and the moderator whitelist trust this email: require Google to have verified it
      if (!profile.sub || !profile.email || profile.email_verified !== true) {
        return Response.redirect(`${url.origin}/?notice=email_unverified`, 302);
      }

      const reg = getRegistryStub(env);
      const upsertRes = await reg.fetch('https://registry/users/upsert-google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          googleId: profile.sub,
          email: profile.email,
          name: profile.name || profile.email.split('@')[0],
          avatarUrl: profile.picture || null,
        }),
      });

      if (!upsertRes.ok) throw new Error('Could not save the user');
      const { user } = (await upsertRes.json()) as { user: { id: string } };
      const sessionJwt = await createSession(user.id, 30 * 24 * 60 * 60 * 1000, env);

      const nextPath = safeReturnPath(stored.returnTo, url.origin);
      const headers = new Headers({ Location: `${url.origin}${nextPath}` });
      headers.append('Set-Cookie', buildCookie(SESSION_COOKIE, sessionJwt, 30 * 24 * 3600, isHttps));
      headers.append('Set-Cookie', buildCookie(OAUTH_COOKIE, '', 0, isHttps));

      return new Response(null, { status: 302, headers });
    } catch {
      // Google unreachable or answering something unexpected: back to the home page with a notice, not a 500
      return Response.redirect(`${url.origin}/?notice=auth_failed`, 302);
    }
  }

  // 4. Logout: POST /api/auth/logout
  if (pathname === '/api/auth/logout' && request.method === 'POST') {
    // Delete the server-side session so a copied cookie stops working too
    await revokeSession(request, env).catch(() => {});
    return Response.json(
      { ok: true },
      {
        headers: {
          'Set-Cookie': buildCookie(SESSION_COOKIE, '', 0, isHttps),
          ...securityHeaders(),
        },
      }
    );
  }

  // 5. Activate 7-day Pro Trial: POST /api/auth/trial
  if (pathname === '/api/auth/trial' && request.method === 'POST') {
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json({ error: 'Inicia sesión con Google primero.' }, { status: 401 });
    }
    const reg = getRegistryStub(env);
    const res = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}/trial`, {
      method: 'POST',
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 6. Update profile (display name & custom avatar photo): POST /api/auth/profile (or /api/auth/name)
  if ((pathname === '/api/auth/profile' || pathname === '/api/auth/name') && request.method === 'POST') {
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json({ error: 'Inicia sesión primero.' }, { status: 401, headers: securityHeaders() });
    }
    const body = (await request.json().catch(() => ({}))) as {
      name?: string;
      avatarUrl?: string | null;
      resetAvatar?: boolean;
    };
    const payload: { name?: string; avatarUrl?: string | null; resetAvatar?: boolean } = {};
    if (body.name !== undefined) {
      const cleanName = sanitizeDisplayName(body.name, '');
      if (!cleanName || cleanName.length < 2) {
        return Response.json({ error: 'Escribe un nombre válido (2 a 32 caracteres).' }, { status: 400, headers: securityHeaders() });
      }
      payload.name = cleanName;
    }
    if (body.resetAvatar) {
      payload.resetAvatar = true;
    } else if (typeof body.avatarUrl === 'string' && body.avatarUrl.length > 0) {
      if (!/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]{16,65000}$/.test(body.avatarUrl)) {
        return Response.json({ error: 'La foto de perfil no tiene un formato válido o supera el tamaño permitido.' }, { status: 400, headers: securityHeaders() });
      }
      payload.avatarUrl = body.avatarUrl;
    }

    const reg = getRegistryStub(env);
    const res = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  return null;
}
