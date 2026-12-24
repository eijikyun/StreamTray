import { getPlanLimits, type PlanId } from '../config/plans';
import { getSessionUserId } from '../security/session';
import {
  ALLOWED_MIME,
  isAnimatedImage,
  normalizeModCode,
  randomRoomId,
  sanitizeDisplayName,
  sanitizeHexColor,
  sanitizePlainText,
  sanitizeRoomTitle,
  securityHeaders,
  validateMediaKey,
  verifyFileMagicBytes,
} from '../security/validation';
import { saveMediaObject, serveMediaObject } from '../storage/media-store';
import { resolveGifLink, validGifMediaUrl } from '../security/gif-links';
import { fetchYouTubeTitle, parseYouTubeLink } from '../security/youtube';
import { SESSION_UID_HEADER, type Env, type RoomMeta, type TrayItem } from '../types';
import { getRegistryStub } from './auth';

function getRoomStub(env: Env, roomId: string) {
  const id = env.STREAM_ROOM.idFromName(roomId);
  return env.STREAM_ROOM.get(id);
}

/** Headers for internal room calls: JSON + the caller's verified session user id (if any). */
function roomHeaders(uid: string | null): Record<string, string> {
  return uid
    ? { 'Content-Type': 'application/json', [SESSION_UID_HEADER]: uid }
    : { 'Content-Type': 'application/json' };
}

/**
 * Modular HTTP API router.
 * Future auth (/api/auth/*) and billing (/api/billing/*) routers plug in cleanly alongside this module.
 */
export async function handleApiRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;

  // 1. Create room: POST /api/rooms
  if (pathname === '/api/rooms' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { title?: string };
    const title = sanitizeRoomTitle(body.title, 'Sala Principal');
    const uid = await getSessionUserId(request, env);
    const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

    if (googleConfigured && !uid) {
      return Response.json(
        { error: 'Inicia sesión con Google para crear una sala.', code: 'AUTH_REQUIRED' },
        { status: 401, headers: securityHeaders() }
      );
    }

    let ownerEmail: string | undefined;
    if (uid) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { email?: string } };
        ownerEmail = uData.user?.email;
      }
    }

    const roomId = randomRoomId();
    const stub = getRoomStub(env, roomId);
    const res = await stub.fetch('https://room/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, title, ownerUserId: uid ?? undefined, ownerEmail }),
    });
    const meta = (await res.json()) as RoomMeta;

    if (uid) {
      const reg = getRegistryStub(env);
      const regRes = await reg.fetch('https://registry/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: uid,
          roomId: meta.roomId,
          title: meta.title,
          adminToken: meta.tokens.adminToken,
        }),
      });
      if (!regRes.ok) {
        // Over the plan's room limit: destroy the room we just created so it can't be used
        await stub.fetch('https://room/destroy', { method: 'POST', headers: roomHeaders(uid) });
        return new Response(regRes.body, {
          status: regRes.status,
          headers: { 'Content-Type': 'application/json', ...securityHeaders() },
        });
      }
    }

    return Response.json(meta, { headers: securityHeaders() });
  }

  // 1b. Delete room from user's account: DELETE /api/rooms/:roomId
  const delRoomMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)$/i);
  if (delRoomMatch && request.method === 'DELETE') {
    const uid = await getSessionUserId(request, env);
    if (!uid) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const roomId = delRoomMatch[1];
    const reg = getRegistryStub(env);
    await reg.fetch(
      `https://registry/rooms/${encodeURIComponent(roomId)}?userId=${encodeURIComponent(uid)}`,
      { method: 'DELETE' }
    );
    // Really destroy the room (tokens, state, media). The room itself checks uid === owner.
    await getRoomStub(env, roomId).fetch('https://room/destroy', { method: 'POST', headers: roomHeaders(uid) });
    return Response.json({ ok: true }, { headers: securityHeaders() });
  }

  // 2. Verify room token: GET /api/rooms/:roomId/auth?token=...
  const authMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/auth$/i);
  if (authMatch && request.method === 'GET') {
    const roomId = authMatch[1];
    const token = url.searchParams.get('token');
    const uid = await getSessionUserId(request, env);
    const stub = getRoomStub(env, roomId);
    const res = await stub.fetch('https://room/verify', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      // Depends only on the caller's session, never on whether the room exists
      return Response.json(
        { ok: false, error: 'Unauthorized', loginRequired: !uid },
        { status: 401, headers: securityHeaders() }
      );
    }
    const data = (await res.json()) as { role: string };
    // A mod or overlay link alone (it may have leaked) doesn't reveal the room's title or owner
    return Response.json(data.role === 'admin' ? data : { ok: true, role: data.role }, { headers: securityHeaders() });
  }

  // 3. Rotate mod or overlay token: POST /api/rooms/:roomId/tokens/regenerate
  const regenMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/tokens\/regenerate$/i);
  if (regenMatch && request.method === 'POST') {
    const roomId = regenMatch[1];
    const uid = await getSessionUserId(request, env);
    const stub = getRoomStub(env, roomId);
    const res = await stub.fetch('https://room/regenerate-token', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: await request.text(),
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 3a. Check if signed-in user is in the room's mod whitelist: GET /api/rooms/:roomId/mod-access
  const modAccessMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/mod-access$/i);
  if (modAccessMatch && request.method === 'GET') {
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json({ allowed: false, authRequired: true }, { status: 401, headers: securityHeaders() });
    }
    const reg = getRegistryStub(env);
    const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
    const uData = uRes.ok ? ((await uRes.json()) as { user?: { email?: string } }) : null;
    const email = uData?.user?.email || '';

    const stub = getRoomStub(env, modAccessMatch[1]);
    const res = await stub.fetch('https://room/check-mod-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 3b. Mod join with Google session + whitelist + 6-char access code: POST /api/rooms/:roomId/mod-join
  const modJoinMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/mod-join$/i);
  if (modJoinMatch && request.method === 'POST') {
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json({ error: 'Debes iniciar sesión con Google primero.' }, { status: 401, headers: securityHeaders() });
    }
    const reg = getRegistryStub(env);
    const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
    const uData = uRes.ok ? ((await uRes.json()) as { user?: { email?: string } }) : null;
    const email = uData?.user?.email || '';
    const body = (await request.json().catch(() => ({}))) as { code?: string };
    const cleanCode = normalizeModCode(body.code);
    if (!cleanCode || cleanCode.length < 4) {
      return Response.json({ error: 'Formato de código inválido' }, { status: 400, headers: securityHeaders() });
    }

    const roomId = modJoinMatch[1];
    const stub = getRoomStub(env, roomId);
    const res = await stub.fetch('https://room/verify-mod-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cleanCode, email }),
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 4. Upload media: POST /api/rooms/:roomId/upload
  const uploadMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/upload$/i);
  if (uploadMatch && request.method === 'POST') {
    const roomId = uploadMatch[1];
    const form = await request.formData().catch(() => null);
    if (!form) {
      return Response.json({ error: 'Invalid form data' }, { status: 400 });
    }

    const token = String(form.get('token') ?? '');
    const sender = sanitizeDisplayName(form.get('sender'), 'mod');
    const autoSpawn = form.get('autoSpawn') === 'true';
    const aspectRatioRaw = Number(form.get('aspectRatio') ?? 0);
    const file = form.get('file') as unknown as File | string | null;

    if (!file || typeof file === 'string') {
      return Response.json({ error: 'No file provided' }, { status: 400 });
    }

    const uid = await getSessionUserId(request, env);
    const stub = getRoomStub(env, roomId);
    const verifyRes = await stub.fetch('https://room/verify', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({ token }),
    });
    if (!verifyRes.ok) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const verifyData = (await verifyRes.json()) as { role: string; ownerUserId?: string };
    if (verifyData.role !== 'admin' && verifyData.role !== 'mod') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const mimeInfo = ALLOWED_MIME[file.type];
    if (!mimeInfo) {
      return Response.json(
        { error: `Formato no permitido (${file.type || 'desconocido'}). Usa PNG, JPG, WebP, GIF, MP4, WebM, MP3, OGG o WAV.` },
        { status: 415 }
      );
    }

    // Resolve caller's verified Google email for mod role permission checks
    let callerEmail: string | undefined;
    if (uid) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { email?: string; plan?: PlanId } };
        callerEmail = uData.user?.email;
      }
    }

    // Resolve ROOM OWNER's plan first (so mods inherit the streamer's Pro/Founder plan!)
    let effectivePlan: PlanId = 'free';
    const planOwnerId = verifyData.ownerUserId || uid;
    if (planOwnerId) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(planOwnerId)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { plan?: PlanId } };
        if (uData.user?.plan) effectivePlan = uData.user.plan;
      }
    }

    const activeLimits = getPlanLimits(effectivePlan);
    if (mimeInfo.kind === 'video' && !activeLimits.allowVideoUploads) {
      return Response.json(
        { error: 'Los videos están disponibles en el plan Pro o durante tu prueba de 7 días.' },
        { status: 403 }
      );
    }
    if (mimeInfo.kind === 'audio' && !activeLimits.allowAudioUploads) {
      return Response.json(
        { error: 'Los audios están disponibles en el plan Pro o durante tu prueba de 7 días.' },
        { status: 403 }
      );
    }

    // Without R2 files are stored in 1 MB pieces inside the room, so the plan limit applies (Pro: 20 MB)
    const storageCap = activeLimits.maxFileBytes;
    if (file.size <= 0 || file.size > storageCap) {
      return Response.json(
        { error: `El archivo supera el límite de ${Math.round(storageCap / (1024 * 1024))} MB de tu plan ${activeLimits.label}.` },
        { status: 413 }
      );
    }

    const fileBuf = await file.arrayBuffer();
    if (!verifyFileMagicBytes(fileBuf, file.type)) {
      return Response.json(
        { error: 'El contenido del archivo no coincide con un formato multimedia válido.' },
        { status: 415 }
      );
    }

    const itemId = `itm-${crypto.randomUUID().slice(0, 10)}`;
    const storageKey = `rooms/${roomId}/${itemId}.${mimeInfo.ext}`;
    const saved = await saveMediaObject(env, stub, {
      roomId,
      key: storageKey,
      mimeType: file.type,
      data: fileBuf,
      sender,
      token,
      uid,
      email: callerEmail,
    });
    if (!saved.ok) {
      return Response.json({ error: saved.error || 'Error al guardar archivo' }, { status: saved.status || 500 });
    }

    const trayItem: TrayItem = {
      id: itemId,
      kind: mimeInfo.kind,
      name: sanitizePlainText(file.name, 60) || `archivo.${mimeInfo.ext}`,
      sender,
      createdAt: Date.now(),
      url: `/api/media/${storageKey}`,
      r2Key: storageKey,
      mimeType: file.type,
      aspectRatio: Number.isFinite(aspectRatioRaw) && aspectRatioRaw > 0 ? aspectRatioRaw : undefined,
    };

    const trayRes = await stub.fetch('https://room/tray', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({ token, email: callerEmail, item: trayItem, autoSpawn, animated: isAnimatedImage(fileBuf, file.type) }),
    });

    return new Response(trayRes.body, {
      status: trayRes.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 5. Add text meme: POST /api/rooms/:roomId/text
  const textMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/text$/i);
  if (textMatch && request.method === 'POST') {
    const roomId = textMatch[1];
    const body = (await request.json().catch(() => ({}))) as {
      token?: string;
      text?: string;
      sender?: string;
      textColor?: string;
      bgColor?: string;
      fontSize?: number;
      autoSpawn?: boolean;
    };
    const text = sanitizePlainText(body.text, 200);
    if (!text) {
      return Response.json({ error: 'Texto vacío' }, { status: 400 });
    }

    const trayItem: TrayItem = {
      id: `txt-${crypto.randomUUID().slice(0, 10)}`,
      kind: 'text',
      name: text.slice(0, 36),
      sender: sanitizeDisplayName(body.sender, 'mod'),
      createdAt: Date.now(),
      text,
      textColor: sanitizeHexColor(body.textColor, '#ffffff'),
      bgColor: sanitizeHexColor(body.bgColor, '#111827', true),
      fontSize: typeof body.fontSize === 'number' ? Math.min(96, Math.max(18, body.fontSize)) : 42,
    };

    let callerEmail: string | undefined;
    const uid = await getSessionUserId(request, env);
    if (uid) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { email?: string } };
        callerEmail = uData.user?.email;
      }
    }

    const stub = getRoomStub(env, roomId);
    const trayRes = await stub.fetch('https://room/tray', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({
        token: body.token,
        email: callerEmail,
        item: trayItem,
        autoSpawn: Boolean(body.autoSpawn),
      }),
    });

    return new Response(trayRes.body, {
      status: trayRes.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 5b. Resolve a GIF link (Tenor/Giphy/Imgur page or file) to the direct GIF: POST /api/gif-resolve
  if (pathname === '/api/gif-resolve' && request.method === 'POST') {
    const uid = await getSessionUserId(request, env);
    if (!uid) {
      return Response.json({ error: 'Inicia sesión para enviar GIFs por enlace.' }, { status: 401, headers: securityHeaders() });
    }
    const body = (await request.json().catch(() => ({}))) as { url?: string };
    const resolved = await resolveGifLink(String(body.url ?? ''));
    if (!resolved) {
      return Response.json(
        { error: 'Ese enlace no es un GIF de Tenor, Giphy o Imgur que podamos usar.' },
        { status: 400, headers: securityHeaders() }
      );
    }
    return Response.json({ url: resolved }, { headers: securityHeaders() });
  }

  // 5d. Add a YouTube video by link (nothing downloaded): POST /api/rooms/:roomId/youtube
  const ytMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/youtube$/i);
  if (ytMatch && request.method === 'POST') {
    const roomId = ytMatch[1];
    const body = (await request.json().catch(() => ({}))) as {
      token?: string;
      url?: string;
      sender?: string;
      autoSpawn?: boolean;
    };
    const yt = parseYouTubeLink(String(body.url ?? ''));
    if (!yt) {
      return Response.json({ error: 'Ese enlace no es un vídeo de YouTube válido.' }, { status: 400 });
    }
    const title = await fetchYouTubeTitle(yt.id);
    const trayItem: TrayItem = {
      id: `yt-${crypto.randomUUID().slice(0, 10)}`,
      kind: 'youtube',
      name: title || 'Vídeo de YouTube',
      sender: sanitizeDisplayName(body.sender, 'mod'),
      createdAt: Date.now(),
      url: `https://www.youtube.com/watch?v=${yt.id}`,
      videoId: yt.id,
      startSec: yt.start,
      aspectRatio: 16 / 9,
    };

    let callerEmail: string | undefined;
    const uid = await getSessionUserId(request, env);
    if (uid) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { email?: string } };
        callerEmail = uData.user?.email;
      }
    }

    const stub = getRoomStub(env, roomId);
    const trayRes = await stub.fetch('https://room/tray', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({ token: body.token, email: callerEmail, item: trayItem, autoSpawn: Boolean(body.autoSpawn) }),
    });
    return new Response(trayRes.body, {
      status: trayRes.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 5c. Add a GIF by link (no upload, nothing stored): POST /api/rooms/:roomId/gif
  const gifMatch = pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/gif$/i);
  if (gifMatch && request.method === 'POST') {
    const roomId = gifMatch[1];
    const body = (await request.json().catch(() => ({}))) as {
      token?: string;
      url?: string;
      sender?: string;
      autoSpawn?: boolean;
      aspectRatio?: number;
    };
    // Only a direct GIF file on an allowed host (resolve page links first with /api/gif-resolve)
    const gifUrl = validGifMediaUrl(String(body.url ?? ''));
    if (!gifUrl) {
      return Response.json({ error: 'Ese enlace no es un GIF de Tenor, Giphy o Imgur que podamos usar.' }, { status: 400 });
    }
    const aspect = Number(body.aspectRatio);
    const trayItem: TrayItem = {
      id: `gif-${crypto.randomUUID().slice(0, 10)}`,
      kind: 'image',
      name: 'GIF',
      sender: sanitizeDisplayName(body.sender, 'mod'),
      createdAt: Date.now(),
      url: gifUrl,
      mimeType: 'image/gif',
      aspectRatio: Number.isFinite(aspect) && aspect > 0.1 && aspect < 10 ? aspect : 1,
    };

    let callerEmail: string | undefined;
    const uid = await getSessionUserId(request, env);
    if (uid) {
      const reg = getRegistryStub(env);
      const uRes = await reg.fetch(`https://registry/users/${encodeURIComponent(uid)}`);
      if (uRes.ok) {
        const uData = (await uRes.json()) as { user?: { email?: string } };
        callerEmail = uData.user?.email;
      }
    }

    const stub = getRoomStub(env, roomId);
    const trayRes = await stub.fetch('https://room/tray', {
      method: 'POST',
      headers: roomHeaders(uid),
      body: JSON.stringify({ token: body.token, email: callerEmail, item: trayItem, autoSpawn: Boolean(body.autoSpawn) }),
    });
    return new Response(trayRes.body, {
      status: trayRes.status,
      headers: { 'Content-Type': 'application/json', ...securityHeaders() },
    });
  }

  // 6. YouTube Live Chat read-only proxy: GET /api/chat/youtube?v=<11-char-id>[&c=<cont>&k=<apiKey>]
  if (pathname === '/api/chat/youtube' && request.method === 'GET') {
    const videoId = (url.searchParams.get('v') || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return Response.json({ error: 'ID de video de YouTube inválido' }, { status: 400, headers: securityHeaders() });
    }
    let continuation = (url.searchParams.get('c') || '').trim();
    let apiKey = (url.searchParams.get('k') || '').trim();
    if (continuation.length > 500 || (apiKey && !/^[A-Za-z0-9_-]{20,80}$/.test(apiKey))) {
      return Response.json({ error: 'Parámetros de chat inválidos' }, { status: 400, headers: securityHeaders() });
    }

    const ytHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    };

    try {
      if (!continuation || !apiKey) {
        const pageRes = await fetch(`https://www.youtube.com/live_chat?is_popout=1&v=${videoId}`, {
          headers: ytHeaders,
          signal: AbortSignal.timeout(5000),
        });
        if (!pageRes.ok) {
          return Response.json({ messages: [], live: false }, { headers: securityHeaders() });
        }
        const html = await pageRes.text();
        const keyMatch = html.match(/"INNERTUBE_API_KEY":"([A-Za-z0-9_-]{20,80})"/);
        const contMatch = html.match(/"continuation":"([^"]{20,450})"/);
        if (!keyMatch || !contMatch) {
          return Response.json({ messages: [], live: false }, { headers: securityHeaders() });
        }
        apiKey = keyMatch[1];
        continuation = contMatch[1];
        return Response.json(
          { messages: [], live: true, continuation, apiKey, pollMs: 3000 },
          { headers: securityHeaders() }
        );
      }

      const apiRes = await fetch(`https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${apiKey}`, {
        method: 'POST',
        headers: { ...ytHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: '2.20240701.00.00' } },
          continuation,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!apiRes.ok) {
        return Response.json({ messages: [], live: false }, { headers: securityHeaders() });
      }
      const data = (await apiRes.json()) as {
        continuationContents?: {
          liveChatContinuation?: {
            continuations?: Array<{
              invalidationContinuationData?: { continuation?: string; timeoutMs?: number };
              timedContinuationData?: { continuation?: string; timeoutMs?: number };
            }>;
            actions?: Array<{
              addChatItemAction?: {
                item?: {
                  liveChatTextMessageRenderer?: {
                    id?: string;
                    authorName?: { simpleText?: string };
                    message?: { runs?: Array<{ text?: string; emoji?: { shortcuts?: string[] } }> };
                    authorBadges?: Array<{ liveChatAuthorBadgeRenderer?: { tooltip?: string } }>;
                  };
                };
              };
            }>;
          };
        };
      };

      const contBlock = data.continuationContents?.liveChatContinuation;
      const nextContObj = contBlock?.continuations?.[0];
      const nextCont =
        nextContObj?.invalidationContinuationData?.continuation ||
        nextContObj?.timedContinuationData?.continuation ||
        continuation;
      const pollMs = Math.max(
        2500,
        Math.min(
          10000,
          nextContObj?.invalidationContinuationData?.timeoutMs ||
            nextContObj?.timedContinuationData?.timeoutMs ||
            3500
        )
      );

      const messages: Array<{ id: string; author: string; text: string; badge?: string }> = [];
      for (const act of contBlock?.actions || []) {
        const r = act.addChatItemAction?.item?.liveChatTextMessageRenderer;
        if (!r?.id) continue;
        const author = (r.authorName?.simpleText || 'Viewer').slice(0, 40);
        const text = (r.message?.runs || [])
          .map((run) => run.text || run.emoji?.shortcuts?.[0] || '')
          .join('')
          .trim()
          .slice(0, 260);
        if (!text) continue;
        const badgeTip = r.authorBadges?.[0]?.liveChatAuthorBadgeRenderer?.tooltip || '';
        const badge = /owner|propietario/i.test(badgeTip)
          ? 'HOST'
          : /moderator|moderador/i.test(badgeTip)
            ? 'MOD'
            : /member|miembro/i.test(badgeTip)
              ? 'MEM'
              : undefined;
        messages.push({ id: r.id, author, text, badge });
      }

      return Response.json(
        { messages, live: true, continuation: nextCont, apiKey, pollMs },
        { headers: securityHeaders() }
      );
    } catch {
      return Response.json({ messages: [], live: false }, { headers: securityHeaders() });
    }
  }

  // 7. Serve proxied media: GET /api/media/rooms/:roomId/:file
  if (pathname.startsWith('/api/media/') && (request.method === 'GET' || request.method === 'HEAD')) {
    let key: string;
    try {
      key = decodeURIComponent(pathname.slice('/api/media/'.length));
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    const parsed = validateMediaKey(key);
    if (!parsed) {
      return new Response('Forbidden', { status: 403 });
    }
    const stub = getRoomStub(env, parsed.roomId);
    return serveMediaObject(env, stub, key, request);
  }

  return null;
}
