import { DurableObject } from 'cloudflare:workers';
import {
  constantTimeEqual,
  isValidEmail,
  normalizeModCode,
  sanitizeDisplayName,
  sanitizeHexColor,
  sanitizePlainText,
  sanitizeRoomTitle,
} from './security/validation';
import { getPlanLimits, type PlanLimits } from './config/plans';
import { SESSION_UID_HEADER } from './types';
import type {
  AuthVia,
  Env,
  ModEntry,
  ModLevel,
  PresenceInfo,
  Role,
  RoomMeta,
  RoomSettings,
  ScheduledAlert,
  StageItem,
  TrayItem,
  WsAttachment,
} from './types';

function normalizeModLevel(raw: unknown): ModLevel {
  if (raw === 'modbeginner' || raw === 'modmedium' || raw === 'modexpert') return raw;
  return 'modbeginner';
}

function generateToken(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateModCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (const b of bytes) raw += chars[b % chars.length];
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/** Hard ceiling when media lives in the Durable Object's SQLite (no R2). */
const SQLITE_MAX_ROOM_BYTES = 200 * 1024 * 1024;
const MEDIA_CHUNK_BYTES = 1024 * 1024;
const LIMITS_CACHE_MS = 60 * 1000;
/** Rooms younger than this skip the "still registered?" check (registry insert happens right after /init). */
const REGISTRY_GRACE_MS = 60 * 1000;

/** Upload throttles (per sliding minute). */
const RATE_WINDOW_MS = 60 * 1000;
const MAX_FILES_PER_CALLER = 20;
const MAX_FILES_PER_ROOM = 60;
const MAX_TEXTS_PER_CALLER = 30;
const MAX_WIDGETS_PER_CALLER = 20;
const MAX_TRAY_ITEMS = 60;
// Drawing and writing straight on the board
const MAX_BOARD_ITEMS_PER_CALLER = 90; // per minute
const MAX_DRAWINGS_ON_STAGE = 60;
const MAX_POINTS_PER_STROKE = 400;
// Undo: items taken off the board can be put back for a while (only these, never an item sent by a client)
const MAX_RECENTLY_REMOVED = 40;
// Bump when the OBS overlay page learns to draw something new, so the studio can ask
// the streamer to refresh the browser source cache (2 = drawings)
const OVERLAY_VERSION = 7; // 3 = YouTube, 4 = mirror, 5 = live chat, 6 = visual code widgets, 7 = clean YouTube player
const RECENTLY_REMOVED_MS = 15 * 60 * 1000;

type AuthResult = { role: Role; via: AuthVia };
type MediaRow = { key: string; size: number; created_at: number; src: 'sqlite' | 'r2' };

const DEFAULT_CHAT: NonNullable<RoomSettings['chat']> = {
  enabled: false,
  platform: 'twitch',
  channel: '',
  style: 'cards',
  position: 'bottom-left',
  maxMessages: 5,
  activeSeconds: 12,
};

const DEFAULT_SETTINGS: RoomSettings = {
  allowModsLive: false,
  mutedAll: false,
  defaultDurationSec: 0,
  chat: { ...DEFAULT_CHAT },
};

function sanitizeChatChannel(platform: 'twitch' | 'youtube', raw: unknown): string {
  const s = String(raw ?? '').trim().slice(0, 180);
  if (!s) return '';
  if (platform === 'twitch') {
    const cleaned = s
      .replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '')
      .replace(/^@/, '')
      .split(/[/?#]/)[0]
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, 32);
    return cleaned;
  }
  // YouTube: accept 11-char video ID or watch/live/youtu.be URL
  const ytMatch = s.match(/(?:v=|\/live\/|youtu\.be\/|\/embed\/)([A-Za-z0-9_-]{11})/);
  if (ytMatch) return ytMatch[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  return s.replace(/[^A-Za-z0-9_@-]/g, '').slice(0, 48);
}

export class StreamRoom extends DurableObject<Env> {
  private meta: RoomMeta | null = null;
  private settings: RoomSettings = { ...DEFAULT_SETTINGS };
  private stage: Map<string, StageItem> = new Map();
  private tray: Map<string, TrayItem> = new Map();
  private approvalQueue: Map<string, TrayItem> = new Map();
  /** Who sent each queued item (id -> mod email), so only they see it as pending. Never broadcast. */
  private queueOwners: Map<string, string> = new Map();
  /** Who sent each tray item (id -> mod email), so a mod can delete their own. Never broadcast. */
  private trayOwners: Map<string, string> = new Map();
  private alerts: Map<string, ScheduledAlert> = new Map();
  private allowedMods: Map<string, ModLevel> = new Map();
  private modIndexChecked = false;
  private codeAttempts: Map<string, { count: number; resetAt: number }> = new Map();
  private previewActive = false;
  private topZ = 1;
  private loaded = false;
  /** True when the owner deleted this room from their account: every access is refused. */
  private disabled = false;
  private registryChecked = false;
  private limitsCache: { limits: PlanLimits; at: number } | null = null;
  private recentlyRemoved = new Map<string, { item: StageItem; at: number }>();
  private rateHits: Map<string, number[]> = new Map();

  /** Sliding-window limiter kept in memory (one instance per room). Records the hit when allowed. */
  private takeRate(keys: Array<[string, number]>): boolean {
    const now = Date.now();
    const lists = keys.map(([k, max]) => {
      const recent = (this.rateHits.get(k) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
      this.rateHits.set(k, recent);
      return { recent, max };
    });
    if (lists.some(({ recent, max }) => recent.length >= max)) return false;
    for (const { recent } of lists) recent.push(now);
    return true;
  }

  private reqIdOf(msg: Record<string, unknown>): string | undefined {
    return typeof msg.reqId === 'string' && /^[a-z0-9-]{1,40}$/i.test(msg.reqId) ? msg.reqId : undefined;
  }

  private rememberRemoved(item: StageItem): void {
    this.recentlyRemoved.delete(item.id);
    this.recentlyRemoved.set(item.id, { item, at: Date.now() });
    while (this.recentlyRemoved.size > MAX_RECENTLY_REMOVED) {
      const oldest = this.recentlyRemoved.keys().next().value as string;
      this.recentlyRemoved.delete(oldest);
    }
  }

  private callerKey(uid: string | null, role: Role): string {
    return uid ? `uid:${uid}` : `role:${role}`;
  }

  private allowFileUpload(uid: string | null, role: Role): boolean {
    return this.takeRate([
      [`file:${this.callerKey(uid, role)}`, MAX_FILES_PER_CALLER],
      ['file:room', MAX_FILES_PER_ROOM],
    ]);
  }

  /**
   * Checked BEFORE storing a file: storing evicts the oldest ones, so holding the mod link
   * is not enough. Mods need a whitelisted email and a level that may send this type.
   */
  private canStoreMedia(role: Role | null, email: string | null | undefined, mime: string): boolean {
    if (role === 'admin') return true;
    if (role !== 'mod') return false;
    const level = this.getModLevel(email);
    if (!level) return false;
    return level !== 'modmedium' || mime.startsWith('image/');
  }

  /** Drops the oldest tray items so one more fits. */
  private makeTrayRoom(): void {
    while (this.tray.size >= MAX_TRAY_ITEMS) {
      const oldest = this.tray.keys().next().value as string;
      this.tray.delete(oldest);
      this.trayOwners.delete(oldest);
      this.broadcast({ type: 'tray:removed', id: oldest }, ['admin', 'mod']);
    }
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureTables();
  }

  private ensureTables(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS media_blobs (
        key TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- Files over one SQLite value (2 MB max) are stored in 1 MB pieces; media_blobs.data is then empty
      CREATE TABLE IF NOT EXISTS media_chunks (
        key TEXT NOT NULL,
        idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (key, idx)
      );
      CREATE TABLE IF NOT EXISTS media_r2 (
        key TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private getRegistry() {
    return this.env.ACCOUNT_REGISTRY.get(this.env.ACCOUNT_REGISTRY.idFromName('global-registry'));
  }

  /**
   * Owner's plan limits (cached 60 s). Returns null if the registry could not be reached,
   * so destructive decisions (evicting media) are skipped instead of using wrong limits.
   */
  private async getOwnerLimits(): Promise<PlanLimits | null> {
    if (!this.meta?.ownerUserId) return getPlanLimits('free');
    if (this.limitsCache && Date.now() - this.limitsCache.at < LIMITS_CACHE_MS) {
      return this.limitsCache.limits;
    }
    try {
      const res = await this.getRegistry().fetch(
        `https://registry/users/${encodeURIComponent(this.meta.ownerUserId)}`
      );
      if (!res.ok) return this.limitsCache?.limits ?? null;
      const data = (await res.json()) as { limits?: PlanLimits };
      if (!data.limits) return this.limitsCache?.limits ?? null;
      this.limitsCache = { limits: data.limits, at: Date.now() };
      // Plan downgraded: turn off features the new plan doesn't include
      if (!data.limits.allowModsLive && this.settings.allowModsLive) {
        this.settings.allowModsLive = false;
        await this.persistState();
        this.broadcast({ type: 'room:settings', settings: this.settings, stage: Array.from(this.stage.values()) });
      }
      return data.limits;
    } catch {
      return this.limitsCache?.limits ?? null;
    }
  }

  /** Feature gates use the free plan when limits are unknown (fail closed). */
  private async getGateLimits(): Promise<PlanLimits> {
    return (await this.getOwnerLimits()) ?? getPlanLimits('free');
  }

  private async modsLiveAllowed(): Promise<boolean> {
    if (!this.settings.allowModsLive) return false;
    return (await this.getGateLimits()).allowModsLive;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      await this.checkStillRegistered(); // no-op once checked
      await this.backfillModIndex();
      return;
    }
    const [meta, settings, stageArr, trayArr, queueArr, alertsArr, allowedModsRaw, topZ, queueOwnersArr, trayOwnersArr] = await Promise.all([
      this.ctx.storage.get<RoomMeta>('meta'),
      this.ctx.storage.get<RoomSettings>('settings'),
      this.ctx.storage.get<StageItem[]>('stage'),
      this.ctx.storage.get<TrayItem[]>('tray'),
      this.ctx.storage.get<TrayItem[]>('approvalQueue'),
      this.ctx.storage.get<ScheduledAlert[]>('alerts'),
      this.ctx.storage.get<Array<string | ModEntry>>('allowedMods'),
      this.ctx.storage.get<number>('topZ'),
      this.ctx.storage.get<Array<[string, string]>>('queueOwners'),
      this.ctx.storage.get<Array<[string, string]>>('trayOwners'),
    ]);
    this.meta = meta ?? null;
    this.settings = settings ? { ...DEFAULT_SETTINGS, ...settings } : { ...DEFAULT_SETTINGS };
    this.stage = new Map((stageArr ?? []).map((item) => [item.id, item]));
    this.tray = new Map((trayArr ?? []).map((item) => [item.id, item]));
    this.approvalQueue = new Map((queueArr ?? []).map((item) => [item.id, item]));
    this.queueOwners = new Map((queueOwnersArr ?? []).filter(([id]) => this.approvalQueue.has(id)));
    this.trayOwners = new Map((trayOwnersArr ?? []).filter(([id]) => this.tray.has(id)));
    this.alerts = new Map((alertsArr ?? []).map((a) => [a.id, a]));
    this.allowedMods = new Map();
    for (const entry of allowedModsRaw ?? []) {
      if (typeof entry === 'string') {
        this.allowedMods.set(entry.toLowerCase(), 'modbeginner');
      } else if (entry && typeof entry.email === 'string') {
        this.allowedMods.set(entry.email.toLowerCase(), normalizeModLevel(entry.level));
      }
    }
    this.topZ = topZ ?? 1;
    this.pruneExpired(false);
    this.disabled = Boolean(await this.ctx.storage.get<boolean>('disabled'));
    if (this.meta && !this.meta.tokens.dockToken) {
      this.meta.tokens.dockToken = generateToken(24);
      await this.ctx.storage.put('meta', this.meta);
    }
    this.loaded = true;
    await this.checkStillRegistered();
    await this.backfillModIndex();
  }

  /** Tells the account registry this room's mod list, so each mod can see the rooms they belong to. */
  private async syncModIndex(): Promise<boolean> {
    if (!this.meta?.ownerUserId || this.disabled) return false;
    try {
      const res = await this.getRegistry().fetch(
        `https://registry/rooms/${encodeURIComponent(this.meta.roomId)}/mods`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mods: this.getAllowedModsList() }),
        }
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Mod lists saved before the index existed: send them once. */
  private async backfillModIndex(): Promise<void> {
    if (this.modIndexChecked || this.disabled || !this.meta?.ownerUserId) return;
    this.modIndexChecked = true;
    if (await this.ctx.storage.get<boolean>('modsIndexed')) return;
    if (await this.syncModIndex()) await this.ctx.storage.put('modsIndexed', true);
    else this.modIndexChecked = false; // retry on the next request
  }

  /**
   * Reconcile the room with the account registry (the source of truth for ownership), once per room:
   * - Older rooms were created without `ownerUserId` but registered to an account: adopt that owner,
   *   otherwise the owner's session is refused now that the studio link carries no token.
   * - Rooms "deleted" before rooms were really destroyed kept working with their admin link: lock them.
   * The result is persisted, so hibernation wake-ups don't hit the registry again.
   */
  private async checkStillRegistered(): Promise<void> {
    if (this.registryChecked || this.disabled || !this.meta) return;
    if (Date.now() - this.meta.createdAt < REGISTRY_GRACE_MS) return;
    this.registryChecked = true;
    if (await this.ctx.storage.get<string>('registryState')) return;
    try {
      const res = await this.getRegistry().fetch(
        `https://registry/rooms/${encodeURIComponent(this.meta.roomId)}/exists`
      );
      if (!res.ok) {
        this.registryChecked = false;
        return;
      }
      const data = (await res.json()) as { exists?: boolean; ownerUserId?: string; ownerEmail?: string };
      if (data.exists) {
        if (!this.meta.ownerUserId && data.ownerUserId) {
          this.meta.ownerUserId = data.ownerUserId;
          if (data.ownerEmail && isValidEmail(data.ownerEmail)) {
            this.meta.ownerEmail = data.ownerEmail.trim().toLowerCase();
          }
          await this.ctx.storage.put('meta', this.meta);
        }
        await this.ctx.storage.put('registryState', 'verified');
      } else if (data.exists === false) {
        if (this.meta.ownerUserId) {
          this.disabled = true;
          await this.ctx.storage.put('disabled', true);
          for (const ws of this.ctx.getWebSockets()) {
            try { ws.close(4004, 'Room deleted'); } catch {}
          }
          // Deleted by its owner with the old code: its files must not stay reachable by URL
          await this.purgeAllMedia();
        } else {
          // Anonymous room from before Google login existed: keeps working with its admin token
          await this.ctx.storage.put('registryState', 'anonymous');
        }
      }
    } catch {
      this.registryChecked = false; // retry on the next request
    }
  }

  private getAllowedModsList(): ModEntry[] {
    return Array.from(this.allowedMods.entries()).map(([email, level]) => ({ email, level }));
  }

  private getModLevel(email?: string | null): ModLevel | null {
    if (!email) return null;
    const norm = email.trim().toLowerCase();
    if (!norm) return null;
    if (this.meta?.ownerEmail && this.meta.ownerEmail.toLowerCase() === norm) return 'modexpert';
    return this.allowedMods.get(norm) ?? null;
  }

  /** Tells the mod who sent a queued item that it was approved or discarded. */
  private resolveQueued(id: string, approved: boolean): void {
    const email = this.queueOwners.get(id);
    if (!email) return;
    this.queueOwners.delete(id);
    for (const sock of this.ctx.getWebSockets('mod')) {
      const a = sock.deserializeAttachment() as WsAttachment | null;
      if (a?.email?.toLowerCase() === email) {
        try { sock.send(JSON.stringify({ type: 'queue:resolved', id, approved })); } catch {}
      }
    }
  }

  /** Tray items this mod sent (ids only), so their page can offer to delete them. */
  private trayIdsFor(email: string | undefined): string[] {
    if (!email) return [];
    const norm = email.toLowerCase();
    return Array.from(this.trayOwners.entries()).filter(([id, e]) => e === norm && this.tray.has(id)).map(([id]) => id);
  }

  /** Items this mod sent that still wait for the streamer's approval. */
  private pendingFor(email: string | undefined): TrayItem[] {
    if (!email) return [];
    const norm = email.toLowerCase();
    return Array.from(this.approvalQueue.values()).filter((i) => this.queueOwners.get(i.id) === norm);
  }

  private async persistState(): Promise<void> {
    await this.ctx.storage.put({
      settings: this.settings,
      stage: Array.from(this.stage.values()),
      tray: Array.from(this.tray.values()),
      approvalQueue: Array.from(this.approvalQueue.values()),
      queueOwners: Array.from(this.queueOwners.entries()),
      trayOwners: Array.from(this.trayOwners.entries()).filter(([id]) => this.tray.has(id)),
      alerts: Array.from(this.alerts.values()),
      allowedMods: this.getAllowedModsList(),
      topZ: this.topZ,
    });
  }

  private isModEmailAllowed(email?: string | null): boolean {
    return this.getModLevel(email) !== null;
  }

  private sendToClient(clientId: string, payload: unknown): void {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att?.clientId === clientId) {
        try {
          ws.send(raw);
        } catch {
          // ignore
        }
        return;
      }
    }
  }

  /**
   * Who is calling. In rooms with an owner, admin requires the owner's signed session
   * (the admin token alone is not enough), or the rotatable OBS dock link.
   */
  private resolveAuth(token: string | null, uid: string | null): AuthResult | null {
    if (!this.meta || this.disabled) return null;
    const t = this.meta.tokens;
    const owner = this.meta.ownerUserId;
    const isOwner = Boolean(owner && uid && uid === owner);
    if (token) {
      if (constantTimeEqual(token, t.adminToken)) {
        if (!owner) return { role: 'admin', via: 'legacy' };
        return isOwner ? { role: 'admin', via: 'owner' } : null;
      }
      if (t.dockToken && constantTimeEqual(token, t.dockToken)) return { role: 'admin', via: 'dock' };
      if (constantTimeEqual(token, t.modToken)) return { role: 'mod', via: 'token' };
      if (constantTimeEqual(token, t.overlayToken)) return { role: 'overlay', via: 'token' };
    }
    if (isOwner) return { role: 'admin', via: 'owner' };
    return null;
  }

  private resolveRole(token: string | null, uid: string | null): Role | null {
    return this.resolveAuth(token, uid)?.role ?? null;
  }

  /** Owner session or legacy room: may rotate links and destroy. Dock-link admins may not. */
  private canManage(auth: AuthResult | null): boolean {
    return auth?.role === 'admin' && (auth.via === 'owner' || auth.via === 'legacy');
  }

  private getPresence(): PresenceInfo {
    let admins = 0;
    let mods = 0;
    let overlays = 0;
    let overlaysOutdated = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) continue;
      if (att.role === 'admin') admins++;
      else if (att.role === 'mod') mods++;
      else if (att.role === 'overlay') {
        overlays++;
        if ((att.overlayVersion ?? 0) < OVERLAY_VERSION) overlaysOutdated++;
      }
    }
    return { admins, mods, overlays, overlaysOutdated };
  }

  private broadcast(payload: unknown, roles?: Role[], exclude?: WebSocket): void {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att || (roles && !roles.includes(att.role))) continue;
      try {
        ws.send(raw);
      } catch {
        // Ignore closed sockets
      }
    }
  }

  /**
   * Disconnects a client whose access was taken away. close() only asks: a tampered client can ignore it
   * and keep sending, so its attachment is erased first and from then on it is nobody.
   */
  private kick(ws: WebSocket, code: number, reason: string): void {
    ws.serializeAttachment(null);
    try { ws.close(code, reason); } catch {}
  }

  private broadcastPresence(): void {
    this.broadcast({ type: 'presence', presence: this.getPresence() }, ['admin', 'mod']);
  }

  private pruneExpired(notify = true): boolean {
    const now = Date.now();
    let changed = false;
    for (const [id, item] of this.stage.entries()) {
      if (item.expiresAt && item.expiresAt <= now) {
        this.stage.delete(id);
        changed = true;
        if (notify) {
          this.broadcast({ type: 'stage:removed', id });
        }
      }
    }
    return changed;
  }

  // --- Media accounting (SQLite blobs and R2 objects share one per-room quota) ---

  private listMedia(): MediaRow[] {
    return this.ctx.storage.sql
      .exec<MediaRow>(
        `SELECT key, size, created_at, 'sqlite' AS src FROM media_blobs
         UNION ALL
         SELECT key, size, created_at, 'r2' AS src FROM media_r2
         ORDER BY created_at ASC`
      )
      .toArray();
  }

  /** Deletes media files and every tray/queue/stage item that pointed at them. */
  private async deleteMedia(rows: MediaRow[]): Promise<void> {
    if (!rows.length) return;
    const keys = new Set(rows.map((r) => r.key));
    const r2Keys = rows.filter((r) => r.src === 'r2').map((r) => r.key);
    for (const r of rows) {
      this.ctx.storage.sql.exec(
        r.src === 'r2' ? 'DELETE FROM media_r2 WHERE key = ?' : 'DELETE FROM media_blobs WHERE key = ?',
        r.key
      );
      if (r.src !== 'r2') this.ctx.storage.sql.exec('DELETE FROM media_chunks WHERE key = ?', r.key);
    }
    if (r2Keys.length && this.env.MEDIA_BUCKET) {
      for (let i = 0; i < r2Keys.length; i += 1000) {
        await this.env.MEDIA_BUCKET.delete(r2Keys.slice(i, i + 1000));
      }
    }
    let changed = false;
    for (const [id, item] of this.tray) {
      if (item.r2Key && keys.has(item.r2Key)) {
        this.tray.delete(id);
        this.broadcast({ type: 'tray:removed', id }, ['admin', 'mod']);
        changed = true;
      }
    }
    for (const [id, item] of this.approvalQueue) {
      if (item.r2Key && keys.has(item.r2Key)) {
        this.approvalQueue.delete(id);
        this.resolveQueued(id, false);
        this.broadcast({ type: 'queue:removed', id }, ['admin']);
        changed = true;
      }
    }
    for (const [id, item] of this.stage) {
      if (item.r2Key && keys.has(item.r2Key)) {
        this.stage.delete(id);
        this.broadcast({ type: 'stage:removed', id });
        changed = true;
      }
    }
    if (changed) await this.persistState();
  }

  /** Deletes every file of this room: SQLite blobs, the R2 index and all R2 objects under its prefix. */
  private async purgeAllMedia(): Promise<void> {
    this.ctx.storage.sql.exec('DELETE FROM media_blobs');
    this.ctx.storage.sql.exec('DELETE FROM media_chunks');
    this.ctx.storage.sql.exec('DELETE FROM media_r2');
    if (this.env.MEDIA_BUCKET && this.meta) {
      const prefix = `rooms/${this.meta.roomId}/`;
      let cursor: string | undefined;
      do {
        const page = await this.env.MEDIA_BUCKET.list({ prefix, cursor });
        const keys = page.objects.map((o) => o.key);
        if (keys.length) await this.env.MEDIA_BUCKET.delete(keys);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
  }

  private storageCapBytes(limits: PlanLimits, src: 'sqlite' | 'r2'): number {
    return src === 'sqlite' ? Math.min(limits.maxRoomStorageBytes, SQLITE_MAX_ROOM_BYTES) : limits.maxRoomStorageBytes;
  }

  /**
   * Makes room for `incoming` bytes under the owner's plan quota, evicting the oldest files (FIFO).
   * Returns false if the file alone is bigger than the quota.
   */
  private async reserveStorage(incoming: number, src: 'sqlite' | 'r2'): Promise<boolean> {
    const limits = await this.getOwnerLimits();
    // Registry unreachable: never evict on unknown limits; still enforce the SQLite hard ceiling
    const cap = limits ? this.storageCapBytes(limits, src) : src === 'sqlite' ? SQLITE_MAX_ROOM_BYTES : null;
    if (cap === null) return true;
    if (incoming > cap) return false;
    const rows = this.listMedia();
    let total = rows.reduce((sum, r) => sum + Number(r.size), 0);
    const evict: MediaRow[] = [];
    for (const r of rows) {
      if (total + incoming <= cap) break;
      evict.push(r);
      total -= Number(r.size);
    }
    await this.deleteMedia(evict);
    return true;
  }

  /** Deletes media older than the plan's retention window (0 = keep forever). */
  private async pruneMediaByRetention(): Promise<void> {
    const limits = await this.getOwnerLimits();
    if (!limits || limits.mediaRetentionHours <= 0) return;
    const cutoff = Date.now() - limits.mediaRetentionHours * 3600 * 1000;
    await this.deleteMedia(this.listMedia().filter((r) => r.created_at <= cutoff));
  }

  private async nextMediaExpiry(): Promise<number | null> {
    const limits = await this.getOwnerLimits();
    if (!limits || limits.mediaRetentionHours <= 0) return null;
    const oldest = this.listMedia()[0];
    return oldest ? oldest.created_at + limits.mediaRetentionHours * 3600 * 1000 : null;
  }

  private async scheduleNextAlarm(): Promise<void> {
    let earliest: number | null = await this.nextMediaExpiry();
    for (const item of this.stage.values()) {
      if (item.expiresAt && (earliest === null || item.expiresAt < earliest)) {
        earliest = item.expiresAt;
      }
    }
    for (const alert of this.alerts.values()) {
      if (earliest === null || alert.triggerAt < earliest) {
        earliest = alert.triggerAt;
      }
    }
    if (earliest !== null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 250, earliest));
    }
  }

  override async alarm(): Promise<void> {
    await this.ensureLoaded();
    if (this.disabled || !this.meta) return;
    await this.pruneMediaByRetention();
    let changed = this.pruneExpired(true);

    const now = Date.now();
    for (const [id, alert] of this.alerts.entries()) {
      if (alert.triggerAt <= now) {
        this.alerts.delete(id);
        changed = true;
        this.broadcast({ type: 'alert:fired', alert });
        this.broadcast({ type: 'alert:removed', id }, ['admin']);
      }
    }

    if (changed) {
      await this.persistState();
    }
    await this.scheduleNextAlarm();
  }

  override async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);
    // Set only by our Worker from the signed session cookie (stripped from client requests)
    const uid = request.headers.get(SESSION_UID_HEADER) || null;

    // WebSocket upgrade
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const token = url.searchParams.get('token');
      const auth = this.resolveAuth(token, uid);
      if (!auth) {
        return new Response('Invalid or expired room token', { status: 401 });
      }
      const role = auth.role;
      const rawName = sanitizeDisplayName(url.searchParams.get('name'), '');
      // Strictly trust server-verified email injected from HttpOnly session cookie (anti-spoofing)
      const verifiedEmail = (request.headers.get('X-Verified-Email') ?? '').trim().toLowerCase();
      const modLevel = role === 'mod' ? this.getModLevel(verifiedEmail) : role === 'admin' ? 'modexpert' : undefined;
      if (role === 'mod' && !modLevel) {
        return new Response('Moderator email not authorized', { status: 403 });
      }

      // Plan quota: concurrent moderators (the same mod reconnecting doesn't count twice)
      if (role === 'mod') {
        const limits = await this.getGateLimits();
        const others = new Set<string>();
        for (const sock of this.ctx.getWebSockets('mod')) {
          const a = sock.deserializeAttachment() as WsAttachment | null;
          if (a?.email && a.email !== verifiedEmail) others.add(a.email);
        }
        if (others.size >= limits.maxConcurrentMods) {
          return new Response(
            `El plan ${limits.label} de esta sala permite ${limits.maxConcurrentMods} ${limits.maxConcurrentMods === 1 ? 'moderador' : 'moderadores'} a la vez.`,
            { status: 429 }
          );
        }
      }
      const name = rawName || (role === 'admin' ? 'Streamer' : role === 'mod' ? 'Mod' : 'OBS');

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const attachment: WsAttachment = {
        clientId: crypto.randomUUID(),
        role,
        name,
        email: verifiedEmail || undefined,
        modLevel: modLevel ?? undefined,
        via: auth.via,
        overlayVersion: role === 'overlay' ? Number(url.searchParams.get('v')) || 0 : undefined,
      };

      this.ctx.acceptWebSocket(server, [role, `via:${auth.via}`]);
      server.serializeAttachment(attachment);

      this.pruneExpired(false);

      // Send initial sync directly to newly connected socket
      server.send(
        JSON.stringify({
          type: 'sync',
          clientId: attachment.clientId,
          role,
          modLevel: attachment.modLevel,
          roomId: this.meta!.roomId,
          title: this.meta!.title,
          settings: { ...this.settings, allowModsLive: await this.modsLiveAllowed() },
          stage: Array.from(this.stage.values()),
          tray: role === 'overlay' ? [] : Array.from(this.tray.values()),
          queue: role === 'admin' ? Array.from(this.approvalQueue.values()) : [],
          myPending: role === 'mod' ? this.pendingFor(attachment.email) : [],
          myTrayIds: role === 'mod' ? this.trayIdsFor(attachment.email) : [],
          alerts: role === 'admin' ? Array.from(this.alerts.values()) : [],
          allowedMods: role === 'admin' ? this.getAllowedModsList() : [],
          previewActive: this.previewActive,
          presence: this.getPresence(),
        })
      );

      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    // Internal HTTP endpoints
    if (url.pathname === '/init' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        roomId?: string;
        title?: string;
        ownerUserId?: string;
        ownerEmail?: string;
      };
      if (this.disabled) {
        return Response.json({ error: 'Room deleted' }, { status: 410 });
      }
      if (!this.meta) {
        this.meta = {
          roomId: body.roomId || `stage-${generateToken(4)}`,
          title: sanitizeRoomTitle(body.title, 'Sala Principal'),
          ownerUserId: body.ownerUserId,
          ownerEmail: isValidEmail(body.ownerEmail) ? body.ownerEmail!.trim().toLowerCase() : undefined,
          createdAt: Date.now(),
          tokens: {
            adminToken: generateToken(24),
            modToken: generateToken(18),
            modCode: generateModCode(),
            overlayToken: generateToken(24),
            dockToken: generateToken(24),
          },
        };
        this.registryChecked = true;
        await this.ctx.storage.put('meta', this.meta);
        await this.persistState();
      } else if (!this.meta.tokens.modCode) {
        this.meta.tokens.modCode = generateModCode();
        await this.ctx.storage.put('meta', this.meta);
      }
      return Response.json(this.meta);
    }

    if (url.pathname === '/verify' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { token?: string };
      const auth = this.resolveAuth(body.token || null, uid);
      if (!auth || !this.meta) {
        return Response.json(
          // Same answer whether or not the room exists (no room enumeration)
          { ok: false, error: 'Unauthorized' },
          { status: 401 }
        );
      }
      if (!this.meta.tokens.modCode) {
        this.meta.tokens.modCode = generateModCode();
        await this.ctx.storage.put('meta', this.meta);
      }
      const t = this.meta.tokens;
      let tokens: Partial<RoomMeta['tokens']> | undefined;
      if (auth.role === 'admin') {
        // Dock-link admins get what the studio needs to run, but not the links that control access
        tokens = this.canManage(auth)
          ? t
          : { modToken: t.modToken, modCode: t.modCode, overlayToken: t.overlayToken };
      }
      return Response.json({
        ok: true,
        role: auth.role,
        via: auth.via,
        canManage: this.canManage(auth),
        roomId: this.meta.roomId,
        title: this.meta.title,
        ownerUserId: this.meta.ownerUserId,
        tokens,
      });
    }

    // Really delete the room: only the owner's session can do it
    if (url.pathname === '/destroy' && request.method === 'POST') {
      if (!this.meta || !this.meta.ownerUserId || uid !== this.meta.ownerUserId) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(4004, 'Room deleted'); } catch {}
      }
      await this.purgeAllMedia();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.ensureTables();
      await this.ctx.storage.put('disabled', true);
      this.meta = null;
      this.disabled = true;
      this.stage.clear();
      this.tray.clear();
      this.approvalQueue.clear();
      this.queueOwners.clear();
      this.trayOwners.clear();
      this.alerts.clear();
      this.allowedMods.clear();
      return Response.json({ ok: true });
    }

    if (url.pathname === '/check-mod-email' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { email?: string };
      // Only whitelisted mods learn that the room exists and its title; everyone else gets the same "no"
      if (!this.meta || this.disabled || !this.isModEmailAllowed(body.email)) {
        return Response.json({ allowed: false });
      }
      return Response.json({ allowed: true, title: this.meta.title });
    }

    if (url.pathname === '/verify-mod-code' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { code?: string; email?: string };
      if (!this.meta || this.disabled || !this.isModEmailAllowed(body.email)) {
        return Response.json(
          { error: 'Tu correo no está en la lista de moderadores autorizados de esta sala.' },
          { status: 403 }
        );
      }

      // Brute-force protection: max 5 failed attempts per 5 minutes per email
      const attemptKey = (body.email || 'anon').toLowerCase();
      const now = Date.now();
      const rec = this.codeAttempts.get(attemptKey);
      if (rec && rec.resetAt > now && rec.count >= 5) {
        return Response.json(
          { error: 'Demasiados intentos fallidos. Espera 5 minutos.' },
          { status: 429 }
        );
      }

      if (!this.meta.tokens.modCode) {
        this.meta.tokens.modCode = generateModCode();
        await this.ctx.storage.put('meta', this.meta);
      }
      const inputCode = normalizeModCode(body.code);
      const actualCode = normalizeModCode(this.meta.tokens.modCode);
      if (!inputCode || !constantTimeEqual(inputCode, actualCode)) {
        const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
        this.codeAttempts.set(attemptKey, { count: nextCount, resetAt: now + 5 * 60 * 1000 });
        return Response.json({ error: 'Código de acceso incorrecto' }, { status: 401 });
      }
      this.codeAttempts.delete(attemptKey);
      return Response.json({
        ok: true,
        roomId: this.meta.roomId,
        title: this.meta.title,
        modToken: this.meta.tokens.modToken,
      });
    }

    if (url.pathname === '/regenerate-token' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        adminToken?: string;
        target?: 'modToken' | 'overlayToken' | 'dockToken';
      };
      const auth = this.resolveAuth(body.adminToken || null, uid);
      if (!this.canManage(auth) || !this.meta) {
        return Response.json(
          { error: 'Solo el dueño de la sala, con su sesión iniciada, puede rotar enlaces.' },
          { status: 403 }
        );
      }
      if (body.target !== 'modToken' && body.target !== 'overlayToken' && body.target !== 'dockToken') {
        return Response.json({ error: 'Invalid target token' }, { status: 400 });
      }

      const newToken = generateToken(body.target === 'modToken' ? 18 : 24);
      this.meta.tokens[body.target] = newToken;
      if (body.target === 'modToken') {
        this.meta.tokens.modCode = generateModCode();
      }
      await this.ctx.storage.put('meta', this.meta);

      // Disconnect existing sockets that used the rotated link
      const targetRole: Role = body.target === 'modToken' ? 'mod' : body.target === 'overlayToken' ? 'overlay' : 'admin';
      for (const ws of this.ctx.getWebSockets(targetRole)) {
        if (targetRole === 'admin') {
          // Dock rotation kicks every admin that isn't the owner's session (incl. sockets from before this change)
          const a = ws.deserializeAttachment() as WsAttachment | null;
          if (a?.via === 'owner' || a?.via === 'legacy') continue;
        }
        this.kick(ws, 4001, 'Token regenerated by streamer');
      }
      this.broadcastPresence();

      return Response.json({ ok: true, tokens: this.meta.tokens });
    }

    if (url.pathname === '/tray' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        token?: string;
        email?: string;
        item?: TrayItem;
        autoSpawn?: boolean;
        animated?: boolean;
      };
      const role = this.resolveRole(body.token || null, uid);
      if (role !== 'admin' && role !== 'mod') {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (!body.item) {
        return Response.json({ error: 'Missing item' }, { status: 400 });
      }
      // Files are throttled when stored (/media, /media-register); texts are throttled here
      // Texts and GIFs by link are throttled here (files are throttled when stored)
      const isLinkItem = body.item.kind === 'text' || Boolean(body.item.url?.startsWith('https://'));
      if (isLinkItem && !this.takeRate([[`text:${this.callerKey(uid, role)}`, MAX_TEXTS_PER_CALLER]])) {
        return Response.json({ error: 'Vas muy rápido. Espera un momento antes de enviar más textos.' }, { status: 429 });
      }

      const modLevel: ModLevel | null = role === 'admin' ? 'modexpert' : this.getModLevel(body.email);
      if (role === 'mod' && !modLevel) {
        return Response.json({ error: 'No estás autorizado como moderador de esta sala.' }, { status: 403 });
      }

      const isGif = body.animated === true || body.item.mimeType === 'image/gif' || Boolean(body.item.url?.toLowerCase().endsWith('.gif'));

      // Role permission enforcement:
      // - modexpert: can upload everything directly
      // - modmedium: photos/text direct, GIFs (and animated WebP/PNG) MUST go to approval queue, videos/audio forbidden
      // - modbeginner: everything MUST go to approval queue first
      if (body.item.kind === 'youtube' && !(await this.getGateLimits()).allowVideoUploads) {
        return Response.json(
          { error: 'Los vídeos de YouTube están disponibles en el plan Pro del streamer.' },
          { status: 403 }
        );
      }
      if (modLevel === 'modmedium' && (body.item.kind === 'video' || body.item.kind === 'audio' || body.item.kind === 'youtube')) {
        return Response.json(
          { error: 'Tu permiso (modmedium) no permite subir videos ni audios.' },
          { status: 403 }
        );
      }

      const requiresApproval =
        modLevel === 'modbeginner' || (modLevel === 'modmedium' && isGif);

      if (requiresApproval) {
        if (this.approvalQueue.size >= 40) {
          const oldestKey = this.approvalQueue.keys().next().value;
          if (oldestKey) {
            this.approvalQueue.delete(oldestKey);
            this.resolveQueued(oldestKey, false);
            this.broadcast({ type: 'queue:removed', id: oldestKey }, ['admin']);
          }
        }
        this.approvalQueue.set(body.item.id, body.item);
        if (role === 'mod' && body.email) this.queueOwners.set(body.item.id, body.email.trim().toLowerCase());
        await this.persistState();
        this.broadcast({ type: 'queue:added', item: body.item }, ['admin']);
        return Response.json({ ok: true, queued: true, item: body.item });
      }

      // Limit tray size to 60 items to keep storage snappy
      this.makeTrayRoom();

      this.tray.set(body.item.id, body.item);
      if (role === 'mod' && body.email) this.trayOwners.set(body.item.id, body.email.trim().toLowerCase());

      let spawned: StageItem | null = null;
      if (body.autoSpawn && (role === 'admin' || (await this.modsLiveAllowed()))) {
        // Spawn in the left off-screen backstage margin so it never interrupts the live stream
        spawned = this.createStageItemFromTray(body.item, -14, 24);
        this.stage.set(spawned.id, spawned);
        await this.scheduleNextAlarm();
      }

      await this.persistState();

      this.broadcast({ type: 'tray:added', item: body.item }, ['admin', 'mod']);
      if (spawned) {
        this.broadcast({ type: 'stage:added', item: spawned });
      }

      return Response.json({ ok: true, queued: false, item: body.item, spawned });
    }

    // Store media blob directly in SQLite (used when R2 is not enabled — 100% $0 free tier)
    if (url.pathname === '/media' && request.method === 'PUT') {
      const key = url.searchParams.get('key') || '';
      const mime = url.searchParams.get('mime') || 'application/octet-stream';
      const token = url.searchParams.get('token');
      const role = this.resolveRole(token, uid);
      if (role !== 'admin' && role !== 'mod') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (!this.canStoreMedia(role, url.searchParams.get('email'), mime)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!key || !this.meta || !key.startsWith(`rooms/${this.meta.roomId}/`)) {
        return new Response('Invalid key', { status: 400 });
      }
      if (!this.allowFileUpload(uid, role)) {
        return new Response('Too many uploads', { status: 429 });
      }

      const buf = new Uint8Array(await request.arrayBuffer());
      const now = Date.now();

      // Per-room quota from the owner's plan (capped at 200 MB in SQLite mode): evict oldest first
      if (!(await this.reserveStorage(buf.byteLength, 'sqlite'))) {
        return new Response('Room storage quota exceeded', { status: 413 });
      }

      // One SQLite value holds at most 2 MB: store the file in 1 MB pieces
      this.ctx.storage.sql.exec('DELETE FROM media_chunks WHERE key = ?', key);
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO media_blobs (key, mime, data, size, created_at) VALUES (?, ?, ?, ?, ?)',
        key,
        mime,
        new Uint8Array(0),
        buf.byteLength,
        now
      );
      for (let i = 0, idx = 0; i < buf.byteLength; i += MEDIA_CHUNK_BYTES, idx++) {
        this.ctx.storage.sql.exec(
          'INSERT INTO media_chunks (key, idx, data) VALUES (?, ?, ?)',
          key,
          idx,
          buf.subarray(i, Math.min(i + MEDIA_CHUNK_BYTES, buf.byteLength))
        );
      }
      await this.scheduleNextAlarm();

      return Response.json({ ok: true, size: buf.byteLength });
    }

    // R2 mode: reserve quota and record the object BEFORE the Worker writes it to R2
    if (url.pathname === '/media-register' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        key?: string;
        size?: number;
        token?: string;
        email?: string;
        mime?: string;
      };
      const role = this.resolveRole(body.token || null, uid);
      if (role !== 'admin' && role !== 'mod') {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (!this.canStoreMedia(role, body.email, String(body.mime ?? ''))) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      const key = String(body.key ?? '');
      const size = Number(body.size ?? 0);
      if (!this.meta || !key.startsWith(`rooms/${this.meta.roomId}/`) || !Number.isFinite(size) || size <= 0) {
        return Response.json({ error: 'Invalid media' }, { status: 400 });
      }
      if (!this.allowFileUpload(uid, role)) {
        return Response.json({ error: 'Too many uploads' }, { status: 429 });
      }
      if (!(await this.reserveStorage(size, 'r2'))) {
        return Response.json({ error: 'Room storage quota exceeded' }, { status: 413 });
      }
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO media_r2 (key, size, created_at) VALUES (?, ?, ?)',
        key,
        size,
        Date.now()
      );
      await this.scheduleNextAlarm();
      return Response.json({ ok: true });
    }

    if (url.pathname === '/media' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (this.disabled) return new Response('Not found', { status: 404 });
      const key = url.searchParams.get('key') || '';
      const rows = this.ctx.storage.sql
        .exec<{ mime: string; data: ArrayBuffer; size: number }>(
          'SELECT mime, data, size FROM media_blobs WHERE key = ?',
          key
        )
        .toArray();
      if (!rows.length) {
        return new Response('Not found', { status: 404 });
      }
      const row = rows[0];
      let bytes = new Uint8Array(row.data);
      if (bytes.byteLength === 0 && row.size > 0) {
        // Stored in pieces: put them back together
        bytes = new Uint8Array(row.size);
        let offset = 0;
        for (const c of this.ctx.storage.sql.exec<{ data: ArrayBuffer }>(
          'SELECT data FROM media_chunks WHERE key = ? ORDER BY idx',
          key
        )) {
          const part = new Uint8Array(c.data);
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        if (offset !== row.size) return new Response('Not found', { status: 404 });
      }
      const headers = new Headers({
        'Content-Type': row.mime,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; media-src 'self'; img-src 'self'",
        'Cache-Control': 'public, max-age=86400',
      });

      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
          const slice = bytes.slice(start, end + 1);
          headers.set('Content-Range', `bytes ${start}-${end}/${bytes.byteLength}`);
          headers.set('Content-Length', String(slice.byteLength));
          return new Response(request.method === 'HEAD' ? null : slice, { status: 206, headers });
        }
      }

      headers.set('Content-Length', String(bytes.byteLength));
      return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers });
    }

    return new Response('Not found', { status: 404 });
  }

  private createStageItemFromTray(trayItem: TrayItem, centerX: number, centerY: number): StageItem {
    const aspect = trayItem.aspectRatio && trayItem.aspectRatio > 0 ? trayItem.aspectRatio : 16 / 9;
    let width = 28;
    let height = 28;

    if (trayItem.kind === 'text') {
      width = 36;
      height = 14;
    } else if (trayItem.kind === 'audio') {
      width = 20;
      height = 10;
    } else if (trayItem.kind === 'youtube') {
      width = 36;
      height = 36; // 16:9 on a 16:9 stage
    } else {
      // Calculate % height relative to 16:9 canvas so aspect ratio is preserved
      width = 28;
      height = clamp((width * (16 / 9)) / aspect, 10, 65);
    }

    const x = clamp(centerX - width / 2, -40, 120);
    const y = clamp(centerY - height / 2, -35, 115);
    this.topZ += 1;

    const expiresAt =
      this.settings.defaultDurationSec > 0
        ? Date.now() + this.settings.defaultDurationSec * 1000
        : null;

    return {
      ...trayItem,
      id: `stg-${crypto.randomUUID().slice(0, 8)}`,
      x,
      y,
      width,
      height,
      rotation: 0,
      zIndex: this.topZ,
      opacity: 1,
      // YouTube always starts very low (5 %); it is turned up from the board
      volume: trayItem.kind === 'youtube' ? 0.05 : 0.8,
      muted: this.settings.mutedAll,
      loop: trayItem.kind === 'video',
      ...(trayItem.kind === 'youtube'
        ? { playing: false, playOffset: trayItem.startSec || 0, playStartedAt: 0 }
        : {}),
      expiresAt,
    };
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ensureLoaded();
    if (typeof message !== 'string') return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }

    if (this.disabled || !this.meta) {
      try { ws.close(4004, 'Room deleted'); } catch {}
      return;
    }

    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att || att.role === 'overlay') return;

    const canEditStage =
      att.role === 'admin' ||
      (att.role === 'mod' && att.modLevel !== 'modbeginner' && (await this.modsLiveAllowed()));

    switch (msg.type) {
      case 'stage:spawn': {
        if (!canEditStage) return;
        const trayId = String(msg.trayId ?? '');
        const trayItem = this.tray.get(trayId);
        if (!trayItem) return;

        // Default spawn is in the left backstage margin (-14%, 24%) unless dropped at explicit x/y
        const cx = typeof msg.x === 'number' ? clamp(msg.x, -35, 125) : -14;
        const cy = typeof msg.y === 'number' ? clamp(msg.y, -30, 120) : 24;
        const stageItem = this.createStageItemFromTray(trayItem, cx, cy);
        this.stage.set(stageItem.id, stageItem);
        await this.persistState();
        await this.scheduleNextAlarm();
        this.broadcast({ type: 'stage:added', item: stageItem, reqId: this.reqIdOf(msg) });
        break;
      }

      case 'stage:draw': {
        // A pen stroke drawn on the board. Points arrive in stage % and are stored
        // relative to their own box, so the drawing can be moved, resized and rotated.
        if (!canEditStage) return;
        if (!this.takeRate([[`board:${att.email ?? att.clientId}`, MAX_BOARD_ITEMS_PER_CALLER]])) return;
        let drawings = 0;
        for (const it of this.stage.values()) if (it.kind === 'drawing') drawings++;
        if (drawings >= MAX_DRAWINGS_ON_STAGE) {
          ws.send(JSON.stringify({ type: 'notice', message: 'Hay demasiados dibujos en el directo. Borra alguno para seguir dibujando.' }));
          return;
        }
        const raw = Array.isArray(msg.points) ? (msg.points as unknown[]) : [];
        const pts: number[] = [];
        for (let i = 0; i + 1 < raw.length && pts.length < MAX_POINTS_PER_STROKE * 2; i += 2) {
          const px = Number(raw[i]);
          const py = Number(raw[i + 1]);
          if (!Number.isFinite(px) || !Number.isFinite(py)) return;
          pts.push(clamp(px, 0, 100), clamp(py, 0, 100));
        }
        if (pts.length < 2) return;
        if (pts.length === 2) pts.push(pts[0] + 0.01, pts[1]); // a dot

        const strokeWidth = clamp(Number(msg.strokeWidth) || 0.4, 0.15, 3);
        // Pad the box by the stroke so thick lines are not clipped
        const padX = strokeWidth / 2;
        const padY = (strokeWidth * 16) / 9 / 2;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < pts.length; i += 2) {
          minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
          minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
        }
        minX -= padX; maxX += padX; minY -= padY; maxY += padY;
        const w = Math.max(maxX - minX, 0.5);
        const h = Math.max(maxY - minY, 0.5);
        const points = pts.map((v, i) => Math.round(((i % 2 === 0 ? v - minX : v - minY) / (i % 2 === 0 ? w : h)) * 1000));

        this.topZ += 1;
        const item: StageItem = {
          id: `stg-${crypto.randomUUID().slice(0, 8)}`,
          kind: 'drawing',
          name: 'Dibujo',
          sender: att.name || (att.role === 'admin' ? 'streamer' : 'mod'),
          createdAt: Date.now(),
          points,
          strokeColor: sanitizeHexColor(typeof msg.color === 'string' ? msg.color : undefined, '#ffffff'),
          strokeWidth,
          x: minX,
          y: minY,
          width: w,
          height: h,
          rotation: 0,
          zIndex: this.topZ,
          opacity: 1,
          volume: 0,
          muted: true,
          loop: false,
          expiresAt: this.settings.defaultDurationSec > 0 ? Date.now() + this.settings.defaultDurationSec * 1000 : null,
        };
        this.stage.set(item.id, item);
        await this.persistState();
        await this.scheduleNextAlarm();
        this.broadcast({ type: 'stage:added', item, reqId: this.reqIdOf(msg) });
        break;
      }

      case 'stage:text': {
        // Text written straight on the board (no tray, no approval: only who can edit the board)
        if (!canEditStage) return;
        if (!this.takeRate([[`board:${att.email ?? att.clientId}`, MAX_BOARD_ITEMS_PER_CALLER]])) return;
        const text = sanitizePlainText(msg.text, 200);
        if (!text) return;
        const fontSize = clamp(Number(msg.fontSize) || 56, 20, 160);
        const longest = Math.max(...text.split('\n').map((l) => l.length));
        const lines = Math.min(6, Math.ceil(text.length / Math.max(1, Math.min(longest, 28))));
        const width = clamp(((Math.min(longest, 28) * fontSize * 0.68 + 96) / 1920) * 100, 6, 75);
        const height = clamp(((lines * fontSize * 1.2 + 24) / 1080) * 100, 4, 60);
        const cx = clamp(Number(msg.x) || 50, 0, 100);
        const cy = clamp(Number(msg.y) || 50, 0, 100);
        this.topZ += 1;
        const item: StageItem = {
          id: `stg-${crypto.randomUUID().slice(0, 8)}`,
          kind: 'text',
          name: 'Texto',
          sender: att.name || (att.role === 'admin' ? 'streamer' : 'mod'),
          createdAt: Date.now(),
          text,
          textColor: sanitizeHexColor(typeof msg.color === 'string' ? msg.color : undefined, '#ffffff'),
          bgColor: 'transparent',
          fontSize,
          x: clamp(cx - width / 2, -40, 120),
          y: clamp(cy - height / 2, -35, 115),
          width,
          height,
          rotation: 0,
          zIndex: this.topZ,
          opacity: 1,
          volume: 0,
          muted: true,
          loop: false,
          expiresAt: this.settings.defaultDurationSec > 0 ? Date.now() + this.settings.defaultDurationSec * 1000 : null,
        };
        this.stage.set(item.id, item);
        await this.persistState();
        await this.scheduleNextAlarm();
        this.broadcast({ type: 'stage:added', item, reqId: this.reqIdOf(msg) });
        break;
      }

      case 'stage:update': {
        if (!canEditStage) return;
        const id = String(msg.id ?? '');
        const current = this.stage.get(id);
        if (!current) return;

        const patch = (msg.patch ?? {}) as Partial<StageItem>;
        if (typeof patch.x === 'number') current.x = clamp(patch.x, -55, 130);
        if (typeof patch.y === 'number') current.y = clamp(patch.y, -50, 125);
        if (typeof patch.width === 'number') current.width = clamp(patch.width, 4, 120);
        if (typeof patch.height === 'number') current.height = clamp(patch.height, 4, 120);
        if (typeof patch.rotation === 'number') current.rotation = patch.rotation % 360;
        if (typeof patch.flipX === 'boolean') current.flipX = current.kind === 'text' || current.kind === 'audio' ? false : patch.flipX;
        if (typeof patch.opacity === 'number') current.opacity = clamp(patch.opacity, 0.1, 1);
        if (typeof patch.volume === 'number') current.volume = clamp(patch.volume, 0, 1);
        if (typeof patch.muted === 'boolean') current.muted = patch.muted;
        if (typeof patch.loop === 'boolean') current.loop = patch.loop;
        if (typeof patch.text === 'string') current.text = sanitizePlainText(patch.text, 200);
        if (patch.zIndex === -1) {
          this.topZ += 1;
          current.zIndex = this.topZ;
        }
        if (typeof msg.durationSec === 'number') {
          current.expiresAt =
            msg.durationSec > 0 ? Date.now() + msg.durationSec * 1000 : null;
          await this.scheduleNextAlarm();
        }

        this.stage.set(id, current);
        // Broadcast immediately to all other clients (and back to sender if zIndex changed)
        this.broadcast(
          { type: 'stage:updated', item: current },
          undefined,
          patch.zIndex === -1 ? undefined : ws
        );

        // Persist when commit is true or non-drag property changed
        if (msg.commit !== false) {
          await this.persistState();
        }
        break;
      }

      case 'stage:remove': {
        if (!canEditStage) return;
        const id = String(msg.id ?? '');
        const removed = this.stage.get(id);
        if (!removed) return;
        this.stage.delete(id);
        this.rememberRemoved(removed);
        await this.persistState();
        this.broadcast({ type: 'stage:removed', id });
        break;
      }

      case 'stage:media': {
        // Play / pause / restart a YouTube video on the board (OBS follows)
        if (!canEditStage) return;
        const item = this.stage.get(String(msg.id ?? ''));
        if (!item || item.kind !== 'youtube') return;
        const now = Date.now();
        const position = (item.playOffset || 0) + (item.playing ? Math.max(0, (now - (item.playStartedAt || now)) / 1000) : 0);
        if (msg.action === 'pause' && item.playing) {
          item.playing = false;
          item.playOffset = position;
        } else if (msg.action === 'ended' && item.playing) {
          item.playing = false;
          item.playOffset = item.startSec || 0;
        } else if (msg.action === 'play' && !item.playing) {
          item.playing = true;
          item.playStartedAt = now;
        } else if (msg.action === 'restart') {
          item.playing = true;
          item.playOffset = item.startSec || 0;
          item.playStartedAt = now;
        } else {
          return;
        }
        await this.persistState();
        this.broadcast({ type: 'stage:updated', item });
        break;
      }

      case 'stage:restore': {
        // Undo of a removal: only items this room took off the board recently
        if (!canEditStage) return;
        const id = String(msg.id ?? '');
        const entry = this.recentlyRemoved.get(id);
        if (!entry || this.stage.has(id) || Date.now() - entry.at > RECENTLY_REMOVED_MS) return;
        if (entry.item.kind === 'drawing') {
          let drawings = 0;
          for (const it of this.stage.values()) if (it.kind === 'drawing') drawings++;
          if (drawings >= MAX_DRAWINGS_ON_STAGE) return;
        }
        this.recentlyRemoved.delete(id);
        const item = { ...entry.item };
        this.topZ += 1;
        item.zIndex = this.topZ;
        if (item.expiresAt && item.expiresAt <= Date.now()) {
          item.expiresAt = this.settings.defaultDurationSec > 0 ? Date.now() + this.settings.defaultDurationSec * 1000 : null;
        }
        this.stage.set(id, item);
        await this.persistState();
        await this.scheduleNextAlarm();
        this.broadcast({ type: 'stage:added', item, reqId: this.reqIdOf(msg) });
        break;
      }

      case 'tray:remove': {
        const id = String(msg.id ?? '');
        const item = this.tray.get(id);
        if (!item) return;
        // Streamer: anything. Mod experto: anything. Other mods: only what they sent.
        const isOwnItem = Boolean(att.email && this.trayOwners.get(id) === att.email.toLowerCase());
        if (att.role !== 'admin' && !(att.role === 'mod' && (att.modLevel === 'modexpert' || isOwnItem))) return;
        this.tray.delete(id);
        this.trayOwners.delete(id);
        await this.persistState();
        this.broadcast({ type: 'tray:removed', id }, ['admin', 'mod']);
        break;
      }

      // A mod takes back something they sent that is still waiting for approval
      case 'queue:withdraw': {
        if (att.role !== 'mod' || !att.email) return;
        const id = String(msg.id ?? '');
        if (!this.approvalQueue.has(id) || this.queueOwners.get(id) !== att.email.toLowerCase()) return;
        this.approvalQueue.delete(id);
        this.resolveQueued(id, false);
        await this.persistState();
        this.broadcast({ type: 'queue:removed', id }, ['admin']);
        break;
      }

      case 'room:clear_tray': {
        if (att.role !== 'admin') return;
        this.tray.clear();
        this.trayOwners.clear();
        await this.persistState();
        this.broadcast({ type: 'tray:cleared' }, ['admin', 'mod']);
        break;
      }

      case 'room:settings': {
        const isExpertMod = att.role === 'mod' && this.getModLevel(att.email) === 'modexpert';
        if (att.role !== 'admin' && !isExpertMod) return;
        const patch = (msg.settings ?? {}) as Partial<RoomSettings>;
        if (att.role === 'admin') {
          if (typeof patch.allowModsLive === 'boolean') {
            if (patch.allowModsLive && !(await this.getGateLimits()).allowModsLive) {
              try {
                ws.send(JSON.stringify({
                  type: 'notice',
                  message: 'Que los mods muevan cosas en directo es una función Pro. Mejora tu plan para activarla.',
                }));
              } catch {}
              this.settings.allowModsLive = false;
            } else {
              this.settings.allowModsLive = patch.allowModsLive;
            }
          }
          if (typeof patch.mutedAll === 'boolean') {
            this.settings.mutedAll = patch.mutedAll;
            for (const item of this.stage.values()) {
              item.muted = patch.mutedAll;
            }
          }
          if (typeof patch.defaultDurationSec === 'number') {
            this.settings.defaultDurationSec = clamp(patch.defaultDurationSec, 0, 300);
          }
        }
        if (patch.chat && typeof patch.chat === 'object') {
          const prev = this.settings.chat ?? { ...DEFAULT_CHAT };
          const platform = patch.chat.platform === 'youtube' ? 'youtube' : patch.chat.platform === 'twitch' ? 'twitch' : prev.platform;
          const style =
            patch.chat.style === 'cards' ||
            patch.chat.style === 'minimal' ||
            patch.chat.style === 'ticker' ||
            patch.chat.style === 'bubble' ||
            patch.chat.style === 'neon' ||
            patch.chat.style === 'glass'
              ? patch.chat.style
              : prev.style;
          const position =
            patch.chat.position === 'bottom-left' ||
            patch.chat.position === 'bottom-right' ||
            patch.chat.position === 'top-left' ||
            patch.chat.position === 'top-right' ||
            patch.chat.position === 'bottom-bar'
              ? patch.chat.position
              : prev.position;
          const channel =
            patch.chat.channel !== undefined ? sanitizeChatChannel(platform, patch.chat.channel) : prev.channel;
          const maxMessages =
            typeof patch.chat.maxMessages === 'number' && Number.isFinite(patch.chat.maxMessages)
              ? clamp(Math.round(patch.chat.maxMessages), 1, 15)
              : prev.maxMessages;
          const rawActive =
            typeof patch.chat.activeSeconds === 'number' && Number.isFinite(patch.chat.activeSeconds)
              ? Math.round(patch.chat.activeSeconds)
              : prev.activeSeconds;
          const activeSeconds = rawActive <= 0 ? 0 : clamp(rawActive, 3, 120);
          const enabled = typeof patch.chat.enabled === 'boolean' ? patch.chat.enabled : prev.enabled;
          this.settings.chat = { enabled, platform, channel, style, position, maxMessages, activeSeconds };
        }
        await this.persistState();
        this.broadcast({
          type: 'room:settings',
          settings: this.settings,
          stage: Array.from(this.stage.values()),
        });
        break;
      }

      case 'chat:test': {
        const isExpertMod = att.role === 'mod' && this.getModLevel(att.email) === 'modexpert';
        if (att.role !== 'admin' && !isExpertMod) return;
        const author = sanitizeDisplayName(msg.author, 'ViewerPro');
        const text = sanitizePlainText(msg.text, 240) || '¡Hola directo! Probando el chat en vivo de StreamTray';
        const color = sanitizeHexColor(String(msg.color ?? ''), '#8b5cf6');
        this.broadcast({ type: 'chat:test', author, text, color, badge: 'MOD' }, ['admin', 'mod', 'overlay']);
        break;
      }

      case 'widget:add': {
        const isExpertMod = att.role === 'mod' && this.getModLevel(att.email) === 'modexpert';
        if (att.role !== 'admin' && !isExpertMod) return;
        const rawCode = typeof msg.code === 'string' ? msg.code.trim() : '';
        if (!rawCode || rawCode.length > 16384) {
          try {
            ws.send(JSON.stringify({ type: 'notice', message: 'El código del recurso visual debe tener entre 1 y 16 384 caracteres.' }));
          } catch {}
          return;
        }
        if (!this.takeRate([[`widget:${att.email ?? att.clientId}`, MAX_WIDGETS_PER_CALLER]])) {
          try {
            ws.send(JSON.stringify({ type: 'notice', message: 'Vas muy rápido. Espera un momento antes de añadir más recursos visuales.' }));
          } catch {}
          return;
        }
        const name = sanitizePlainText(msg.name, 60) || 'Recurso visual';
        const wPct = clamp(Number(msg.width) || 30, 8, 100);
        const hPct = clamp(Number(msg.height) || 30, 8, 100);
        const trayItem: TrayItem = {
          id: `wdg-${crypto.randomUUID().slice(0, 10)}`,
          kind: 'widget',
          name,
          sender: att.role === 'admin' ? 'streamer' : sanitizeDisplayName(att.name, 'mod'),
          createdAt: Date.now(),
          code: rawCode,
          aspectRatio: wPct / Math.max(1, hPct),
        };
        this.makeTrayRoom();
        this.tray.set(trayItem.id, trayItem);
        if (att.role === 'mod' && att.email) {
          this.trayOwners.set(trayItem.id, att.email.toLowerCase());
        }
        this.broadcast({ type: 'tray:added', item: trayItem }, ['admin', 'mod']);

        const allowSpawn = att.role === 'admin' || Boolean(this.settings.allowModsLive);
        if (msg.autoSpawn !== false && allowSpawn) {
          this.topZ += 1;
          const stageItem: StageItem = {
            ...trayItem,
            id: `st-${crypto.randomUUID().slice(0, 10)}`,
            x: clamp(50 - wPct / 2, 0, 92),
            y: clamp(50 - hPct / 2, 0, 92),
            width: wPct,
            height: hPct,
            rotation: 0,
            zIndex: this.topZ,
            opacity: 1,
            volume: 0,
            muted: true,
            loop: false,
            expiresAt: this.settings.defaultDurationSec > 0 ? Date.now() + this.settings.defaultDurationSec * 1000 : null,
          };
          this.stage.set(stageItem.id, stageItem);
          this.broadcast({ type: 'stage:added', item: stageItem, reqId: this.reqIdOf(msg) });
        }
        await this.persistState();
        await this.scheduleNextAlarm();
        break;
      }

      case 'room:panic': {
        if (att.role !== 'admin') return;
        this.stage.clear();
        this.settings.mutedAll = true;
        await this.persistState();
        this.broadcast({ type: 'room:panic', settings: this.settings });
        break;
      }

      case 'alert:schedule': {
        if (att.role !== 'admin') return;
        const title = sanitizePlainText(msg.title, 80);
        const message = sanitizePlainText(msg.message, 180);
        if (!title) return;
        const delaySec = clamp(Number(msg.delaySec ?? 60), 5, 86400);
        const durationSec = clamp(Number(msg.durationSec ?? 8), 3, 30);
        const accentColor = sanitizeHexColor(String(msg.accentColor ?? ''), '#5b4bff');

        const alert: ScheduledAlert = {
          id: `alr-${crypto.randomUUID().slice(0, 8)}`,
          title,
          message,
          accentColor,
          durationSec,
          triggerAt: Date.now() + delaySec * 1000,
          createdAt: Date.now(),
        };

        this.alerts.set(alert.id, alert);
        await this.persistState();
        await this.scheduleNextAlarm();
        this.broadcast({ type: 'alert:added', alert }, ['admin']);
        break;
      }

      case 'alert:trigger_now': {
        if (att.role !== 'admin') return;
        const id = String(msg.id ?? '');
        const alert = this.alerts.get(id);
        if (!alert) return;
        this.alerts.delete(id);
        await this.persistState();
        this.broadcast({ type: 'alert:fired', alert });
        this.broadcast({ type: 'alert:removed', id }, ['admin']);
        break;
      }

      case 'alert:cancel': {
        if (att.role !== 'admin') return;
        const id = String(msg.id ?? '');
        if (!this.alerts.has(id)) return;
        this.alerts.delete(id);
        await this.persistState();
        this.broadcast({ type: 'alert:removed', id }, ['admin']);
        break;
      }

      // --- Approval Queue Actions (Streamer only) ---
      case 'queue:approve': {
        if (att.role !== 'admin') return;
        const id = String(msg.id ?? '');
        const item = this.approvalQueue.get(id);
        if (!item) return;
        this.approvalQueue.delete(id);
        const sentBy = this.queueOwners.get(id);
        this.resolveQueued(id, true);
        this.makeTrayRoom();
        this.tray.set(item.id, item);
        if (sentBy) this.trayOwners.set(item.id, sentBy);

        let spawned: StageItem | null = null;
        if (msg.spawn !== false) {
          spawned = this.createStageItemFromTray(item, -14, 24);
          this.stage.set(spawned.id, spawned);
          await this.scheduleNextAlarm();
        }

        await this.persistState();
        this.broadcast({ type: 'queue:removed', id }, ['admin']);
        this.broadcast({ type: 'tray:added', item }, ['admin', 'mod']);
        if (spawned) {
          this.broadcast({ type: 'stage:added', item: spawned });
        }
        break;
      }

      case 'queue:reject': {
        if (att.role !== 'admin') return;
        const id = String(msg.id ?? '');
        if (!this.approvalQueue.has(id)) return;
        this.approvalQueue.delete(id);
        this.resolveQueued(id, false);
        await this.persistState();
        this.broadcast({ type: 'queue:removed', id }, ['admin']);
        break;
      }

      // --- Manual Moderator Permissions Whitelist ---
      case 'mods:add':
      case 'mods:set_level': {
        if (att.role !== 'admin' || (att.via !== 'owner' && att.via !== 'legacy')) return; // dock link can't grant access
        const email = String(msg.email ?? '').trim().toLowerCase();
        if (!isValidEmail(email)) return;
        const level = normalizeModLevel(msg.level);
        this.allowedMods.set(email, level);
        await this.persistState();
        // Update live connected sockets for that mod immediately
        for (const sock of this.ctx.getWebSockets('mod')) {
          const a = sock.deserializeAttachment() as WsAttachment | null;
          if (a?.email?.toLowerCase() === email) {
            a.modLevel = level;
            sock.serializeAttachment(a);
            try { sock.send(JSON.stringify({ type: 'mod:level', modLevel: level })); } catch {}
          }
        }
        this.broadcast({ type: 'mods:list', allowedMods: this.getAllowedModsList() }, ['admin']);
        await this.syncModIndex();
        break;
      }

      case 'mods:remove': {
        if (att.role !== 'admin' || (att.via !== 'owner' && att.via !== 'legacy')) return;
        const email = String(msg.email ?? '').trim().toLowerCase();
        if (!this.allowedMods.has(email)) return;
        this.allowedMods.delete(email);
        await this.persistState();
        for (const sock of this.ctx.getWebSockets('mod')) {
          const a = sock.deserializeAttachment() as WsAttachment | null;
          if (a?.email?.toLowerCase() === email) {
            this.kick(sock, 4003, 'Removed from moderator list');
          }
        }
        this.broadcast({ type: 'mods:list', allowedMods: this.getAllowedModsList() }, ['admin']);
        this.broadcastPresence();
        await this.syncModIndex();
        break;
      }

      // --- Low-Latency WebRTC P2P Preview Signaling ---
      case 'rtc:stream_state': {
        if (att.role !== 'admin') return;
        this.previewActive = Boolean(msg.active);
        this.broadcast({ type: 'rtc:stream_state', active: this.previewActive, hostId: att.clientId }, ['mod']);
        break;
      }

      case 'rtc:request_offer': {
        if (att.role !== 'mod') return;
        this.broadcast({ type: 'rtc:request_offer', viewerId: att.clientId }, ['admin']);
        break;
      }

      case 'rtc:offer': {
        if (att.role !== 'admin') return;
        const targetId = String(msg.targetId ?? '');
        if (targetId) {
          this.sendToClient(targetId, { type: 'rtc:offer', fromId: att.clientId, sdp: msg.sdp });
        }
        break;
      }

      case 'rtc:answer': {
        if (att.role !== 'mod') return;
        const targetId = String(msg.targetId ?? '');
        if (targetId) {
          this.sendToClient(targetId, { type: 'rtc:answer', fromId: att.clientId, sdp: msg.sdp });
        }
        break;
      }

      case 'rtc:ice': {
        const targetId = String(msg.targetId ?? '');
        if (targetId) {
          this.sendToClient(targetId, { type: 'rtc:ice', fromId: att.clientId, candidate: msg.candidate });
        }
        break;
      }

      // --- Live Multiplayer Cursors (Studio & Mod board ONLY, NEVER OBS overlay) ---
      case 'cursor:move': {
        const x = typeof msg.x === 'number' ? clamp(msg.x, -45, 130) : 50;
        const y = typeof msg.y === 'number' ? clamp(msg.y, -40, 125) : 50;
        this.broadcast(
          {
            type: 'cursor:move',
            clientId: att.clientId,
            name: att.name,
            role: att.role,
            x,
            y,
          },
          ['admin', 'mod'],
          ws
        );
        break;
      }

      case 'user:rename': {
        const nextName = sanitizeDisplayName(msg.name, att.name);
        att.name = nextName;
        ws.serializeAttachment(att);
        this.broadcast(
          { type: 'cursor:rename', clientId: att.clientId, name: nextName },
          ['admin', 'mod'],
          ws
        );
        break;
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    try {
      ws.close();
    } catch {
      // ignore
    }
    if (att?.clientId) {
      this.broadcast({ type: 'cursor:leave', clientId: att.clientId }, ['admin', 'mod']);
    }
    this.broadcastPresence();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // ignore
    }
    this.broadcastPresence();
  }
}
