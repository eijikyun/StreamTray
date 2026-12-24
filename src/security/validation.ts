import type { MediaKind } from '../types';

export const ALLOWED_MIME: Record<string, { ext: string; kind: MediaKind }> = {
  'image/png': { ext: 'png', kind: 'image' },
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'image/gif': { ext: 'gif', kind: 'image' },
  'video/mp4': { ext: 'mp4', kind: 'video' },
  'video/webm': { ext: 'webm', kind: 'video' },
  'audio/mpeg': { ext: 'mp3', kind: 'audio' },
  'audio/ogg': { ext: 'ogg', kind: 'audio' },
  'audio/wav': { ext: 'wav', kind: 'audio' },
};

export function generateToken(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomRoomId(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = 'live-';
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks on tokens/codes.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function securityHeaders(isHttps = true): HeadersInit {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'geolocation=(), microphone=(), payment=()',
  };
  if (isHttps) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

/**
 * Strict field sanitizers ensuring every field only accepts coherent characters.
 */
export function sanitizeRoomTitle(raw: unknown, fallback = 'Sala Principal'): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1F\x7F<>`"']/g, '')
    .replace(/[^\p{L}\p{N}\s\-_.,!¡?¿()&]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || fallback;
}

export function sanitizeDisplayName(raw: unknown, fallback = 'Mod'): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1F\x7F<>`"']/g, '')
    .replace(/[^\p{L}\p{N}\s._\-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return cleaned || fallback;
}

export function sanitizePlainText(raw: unknown, maxLen = 200): string {
  return String(raw ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function isValidEmail(raw: unknown): boolean {
  const s = String(raw ?? '').trim().toLowerCase();
  return s.length >= 5 && s.length <= 120 && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(s);
}

export function normalizeModCode(raw: unknown): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

export function sanitizeHexColor(value: string | undefined, fallback: string, allowTransparent = false): string {
  if (allowTransparent && value === 'transparent') return 'transparent';
  if (value && /^#[0-9a-f]{6}$/i.test(value)) return value;
  return fallback;
}

export function validateMediaKey(key: string): { roomId: string } | null {
  const match = key.match(/^rooms\/([a-z0-9-]+)\/[a-z0-9-]+\.[a-z0-9]+$/i);
  if (!match) return null;
  return { roomId: match[1] };
}

/** Animated WebP or PNG: they move like a GIF, so they follow the same approval rule. */
export function isAnimatedImage(buf: ArrayBuffer, mimeType: string): boolean {
  const b = new Uint8Array(buf);
  const tag = (i: number) => String.fromCharCode(...b.subarray(i, i + 4));
  if (mimeType === 'image/webp') return b.length > 20 && tag(12) === 'VP8X' && (b[20] & 0x02) !== 0;
  if (mimeType !== 'image/png') return false;
  // PNG: walk the chunks; an animated one has "acTL" before the image data
  const view = new DataView(buf);
  for (let i = 8; i + 8 <= b.length; i += view.getUint32(i) + 12) {
    const type = tag(i + 4);
    if (type === 'acTL') return true;
    if (type === 'IDAT') return false;
  }
  return false;
}

/**
 * Verify actual binary magic bytes match the declared MIME type.
 * Prevents attackers from uploading spoofed HTML/SVG/executables disguised as media.
 */
export function verifyFileMagicBytes(buf: ArrayBuffer, mimeType: string): boolean {
  const b = new Uint8Array(buf.slice(0, 16));
  if (b.length < 4) return false;

  switch (mimeType) {
    case 'image/png':
      return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    case 'image/jpeg':
      return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/gif':
      return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
    case 'image/webp':
      return (
        b.length >= 12 &&
        b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
      );
    case 'video/mp4':
      return b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
    case 'video/webm':
      return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    case 'audio/mpeg':
      return (
        (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || // ID3 tag
        (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) // MPEG frame sync
      );
    case 'audio/ogg':
      return b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53;
    case 'audio/wav':
      return (
        b.length >= 12 &&
        b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45
      );
    default:
      return false;
  }
}
