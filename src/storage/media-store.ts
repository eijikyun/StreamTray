import { SESSION_UID_HEADER, type Env } from '../types';
import type { StreamRoom } from '../room';

export interface SaveMediaInput {
  roomId: string;
  key: string;
  mimeType: string;
  data: ArrayBuffer;
  sender: string;
  token: string;
  /** Signed-session user id of the uploader (owner admins authenticate with it). */
  uid?: string | null;
  /** Verified email of the uploader: the room checks it against the mod whitelist before storing. */
  email?: string;
}

/**
 * Storage abstraction so switching between free SQLite Durable Objects
 * and Cloudflare R2 requires zero changes in routes or UI.
 */
export async function saveMediaObject(
  env: Env,
  stub: DurableObjectStub<StreamRoom>,
  input: SaveMediaInput
): Promise<{ ok: boolean; error?: string; status?: number }> {
  const fail = (status: number) => ({
    ok: false,
    status: status === 403 || status === 413 || status === 429 ? status : 500,
    error:
      status === 403
        ? 'No tienes permiso para subir este archivo a la sala.'
        : status === 413
        ? 'La sala no tiene espacio para este archivo en tu plan.'
        : status === 429
          ? 'Vas muy rápido. Espera un minuto antes de subir más archivos.'
          : 'Error al guardar el archivo',
  });
  const uidHeaders: Record<string, string> = input.uid ? { [SESSION_UID_HEADER]: input.uid } : {};

  if (env.MEDIA_BUCKET) {
    // The room reserves plan quota (evicting oldest files) and records the object first
    const regRes = await stub.fetch('https://room/media-register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...uidHeaders },
      body: JSON.stringify({ key: input.key, size: input.data.byteLength, token: input.token, email: input.email, mime: input.mimeType }),
    });
    if (!regRes.ok) return fail(regRes.status);
    await env.MEDIA_BUCKET.put(input.key, input.data, {
      httpMetadata: {
        contentType: input.mimeType,
        cacheControl: 'public, max-age=86400',
      },
      customMetadata: {
        roomId: input.roomId,
        sender: input.sender,
        uploadedAt: String(Date.now()),
      },
    });
    return { ok: true };
  }

  const putUrl = `https://room/media?key=${encodeURIComponent(input.key)}&mime=${encodeURIComponent(input.mimeType)}&token=${encodeURIComponent(input.token)}&email=${encodeURIComponent(input.email ?? '')}`;
  const putRes = await stub.fetch(putUrl, {
    method: 'PUT',
    headers: uidHeaders,
    body: input.data,
  });
  if (!putRes.ok) return fail(putRes.status);
  return { ok: true };
}

export async function serveMediaObject(
  env: Env,
  stub: DurableObjectStub<StreamRoom>,
  key: string,
  request: Request
): Promise<Response> {
  if (!env.MEDIA_BUCKET) {
    const mediaReq = new Request(`https://room/media?key=${encodeURIComponent(key)}`, {
      method: request.method,
      headers: request.headers.get('range') ? { range: request.headers.get('range')! } : undefined,
    });
    return stub.fetch(mediaReq);
  }

  const rangeHeader = request.headers.get('range');
  let object: R2ObjectBody | null = null;

  if (rangeHeader) {
    const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d*)/);
    if (rangeMatch) {
      const offset = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Number(rangeMatch[2]) : undefined;
      object = await env.MEDIA_BUCKET.get(key, {
        range: end !== undefined ? { offset, length: end - offset + 1 } : { offset },
      });
    }
  }

  if (!object) {
    object = await env.MEDIA_BUCKET.get(key);
  }

  if (!object) {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; media-src 'self'; img-src 'self'");
  headers.set('Cache-Control', 'public, max-age=86400');

  if (rangeHeader && object.range && 'offset' in object.range) {
    const start = object.range.offset ?? 0;
    const length = object.range.length ?? object.size - start;
    const end = start + length - 1;
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
    headers.set('Content-Length', String(length));
    return new Response(request.method === 'HEAD' ? null : object.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(object.size));
  return new Response(request.method === 'HEAD' ? null : object.body, { status: 200, headers });
}
