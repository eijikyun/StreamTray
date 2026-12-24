import { DurableObject } from 'cloudflare:workers';
import { getPlanLimits, resolveDesignatedPlan, signupPlan, type PlanId } from './config/plans';
import type { Env, UserProfile, UserRoomSummary } from './types';

const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type UserRow = {
  id: string;
  google_id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  plan: string;
  trial_ends_at: number | null;
  trial_used: number;
  created_at: number;
};

type RoomRow = {
  id: string;
  title: string;
  admin_token: string;
  created_at: number;
};

export class AccountRegistry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        google_id TEXT UNIQUE NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        avatar_url TEXT,
        plan TEXT NOT NULL DEFAULT 'free',
        trial_ends_at INTEGER,
        trial_used INTEGER NOT NULL DEFAULT 0,
        billing_customer_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        admin_token TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rooms_owner ON rooms(owner_user_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      -- Reverse index of each room's mod whitelist, so a mod sees the rooms they were added to
      CREATE TABLE IF NOT EXISTS room_mods (
        room_id TEXT NOT NULL,
        email TEXT NOT NULL,
        level TEXT NOT NULL,
        PRIMARY KEY (room_id, email)
      );
      CREATE INDEX IF NOT EXISTS idx_room_mods_email ON room_mods(email);

      -- Processed billing webhook ids for strict idempotency
      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );

      -- State of each Paddle subscription (a user can have several, e.g. when moving from monthly to yearly)
      CREATE TABLE IF NOT EXISTS subscriptions (
        subscription_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        manage_url TEXT,
        cancel_url TEXT,
        period_starts_at INTEGER, -- start of the billing period being paid
        refunded_at INTEGER,      -- full refund or lost dispute; a later period is a new payment
        adjusted_at INTEGER       -- last refund/dispute event applied (ordering)
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

      -- Old table (one row per user): only read, to copy its rows below
      CREATE TABLE IF NOT EXISTS billing_subscriptions (
        user_id TEXT PRIMARY KEY,
        subscription_id TEXT,
        status TEXT,
        occurred_at INTEGER NOT NULL DEFAULT 0,
        manage_url TEXT,
        cancel_url TEXT
      );

      -- Tracks whether the user customized their name or avatar so Google login won't overwrite it
      CREATE TABLE IF NOT EXISTS user_profile_overrides (
        user_id TEXT PRIMARY KEY,
        custom_name INTEGER NOT NULL DEFAULT 0,
        custom_avatar INTEGER NOT NULL DEFAULT 0
      );

      INSERT OR IGNORE INTO subscriptions (subscription_id, user_id, status, occurred_at, manage_url, cancel_url)
        SELECT subscription_id, user_id, COALESCE(status, ''), occurred_at, manage_url, cancel_url
          FROM billing_subscriptions WHERE subscription_id IS NOT NULL;
    `);
  }

  private sanitizePaddleUrl(raw?: string | null): string | null {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:') return null;
      if (!u.hostname.endsWith('.paddle.com') && u.hostname !== 'paddle.com') return null;
      return u.toString();
    } catch {
      return null;
    }
  }

  /** Any subscription being paid (and not refunded) keeps Pro, whatever happened to the others. */
  private isPaying(userId: string, subscriptionId?: string): boolean {
    return this.ctx.storage.sql
      .exec(
        `SELECT 1 FROM subscriptions
          WHERE user_id = ? AND (? IS NULL OR subscription_id = ?) AND status IN ('active', 'trialing')
            AND (refunded_at IS NULL OR period_starts_at > refunded_at)`,
        userId,
        subscriptionId ?? null,
        subscriptionId ?? null
      )
      .toArray().length > 0;
  }

  private normalizeUser(row: UserRow): UserProfile {
    const designated = resolveDesignatedPlan(row.email, this.env.FOUNDER_EMAILS, this.env.VIP_EMAILS);
    let plan: PlanId = designated ?? ((row.plan as PlanId) || 'free');
    if (!designated && plan === 'trial' && row.trial_ends_at && row.trial_ends_at <= Date.now()) {
      plan = signupPlan();
      this.ctx.storage.sql.exec('UPDATE users SET plan = ? WHERE id = ?', plan, row.id);
    }
    const subRows = this.ctx.storage.sql
      .exec<{ manage_url: string | null; cancel_url: string | null }>(
        `SELECT manage_url, cancel_url FROM subscriptions WHERE user_id = ?
          ORDER BY status IN ('active', 'trialing') DESC, occurred_at DESC LIMIT 1`,
        row.id
      )
      .toArray();
    const sub = subRows[0];
    return {
      id: row.id,
      googleId: row.google_id,
      email: row.email,
      name: row.name,
      avatarUrl: row.avatar_url,
      plan,
      trialEndsAt: row.trial_ends_at,
      trialUsed: Boolean(row.trial_used),
      billingManageUrl: sub?.manage_url ?? null,
      billingCancelUrl: sub?.cancel_url ?? null,
      createdAt: row.created_at,
    };
  }

  private getRoomsForUser(userId: string): UserRoomSummary[] {
    const rows = this.ctx.storage.sql
      .exec<RoomRow>(
        'SELECT id, title, admin_token, created_at FROM rooms WHERE owner_user_id = ? ORDER BY created_at DESC',
        userId
      )
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      adminToken: r.admin_token,
      createdAt: r.created_at,
    }));
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // --- Server-side sessions (logout really ends a session) ---
    if (url.pathname === '/sessions' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { userId?: string; expiresAt?: number };
      if (!body.userId || !body.expiresAt) return Response.json({ error: 'Invalid session' }, { status: 400 });
      const now = Date.now();
      this.ctx.storage.sql.exec('DELETE FROM sessions WHERE expires_at < ?', now);
      const bytes = new Uint8Array(24);
      crypto.getRandomValues(bytes);
      const sid = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      this.ctx.storage.sql.exec(
        'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)',
        sid,
        body.userId,
        body.expiresAt
      );
      return Response.json({ sid });
    }

    const sessionMatch = url.pathname.match(/^\/sessions\/([a-f0-9]{48})$/);
    if (sessionMatch && request.method === 'GET') {
      const rows = this.ctx.storage.sql
        .exec<{ id: string }>(
          'SELECT id FROM sessions WHERE id = ? AND user_id = ? AND expires_at > ?',
          sessionMatch[1],
          url.searchParams.get('uid') || '',
          Date.now()
        )
        .toArray();
      return rows.length ? Response.json({ valid: true }) : Response.json({ valid: false }, { status: 404 });
    }
    if (sessionMatch && request.method === 'DELETE') {
      this.ctx.storage.sql.exec('DELETE FROM sessions WHERE id = ?', sessionMatch[1]);
      return Response.json({ ok: true });
    }

    // Upsert user from Google OAuth
    if (url.pathname === '/users/upsert-google' && request.method === 'POST') {
      const body = (await request.json()) as {
        googleId: string;
        email: string;
        name: string;
        avatarUrl?: string | null;
      };

      const existing = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE google_id = ?', body.googleId)
        .toArray();

      if (existing.length > 0) {
        const u = existing[0];
        const ov = this.ctx.storage.sql
          .exec<{ custom_name: number; custom_avatar: number }>(
            'SELECT custom_name, custom_avatar FROM user_profile_overrides WHERE user_id = ?',
            u.id
          )
          .toArray()[0];
        const nextName = ov?.custom_name ? u.name : body.name;
        const nextAvatar = ov?.custom_avatar ? u.avatar_url : (body.avatarUrl ?? null);
        this.ctx.storage.sql.exec(
          'UPDATE users SET email = ?, name = ?, avatar_url = ? WHERE id = ?',
          body.email,
          nextName,
          nextAvatar,
          u.id
        );
        const updated = this.ctx.storage.sql
          .exec<UserRow>('SELECT * FROM users WHERE id = ?', u.id)
          .one();
        return Response.json({ user: this.normalizeUser(updated) });
      }

      const id = `usr-${crypto.randomUUID().slice(0, 12)}`;
      const now = Date.now();
      this.ctx.storage.sql.exec(
        'INSERT INTO users (id, google_id, email, name, avatar_url, plan, trial_used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        body.googleId,
        body.email,
        body.name,
        body.avatarUrl ?? null,
        signupPlan(),
        0,
        now
      );

      const created = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', id)
        .one();
      return Response.json({ user: this.normalizeUser(created) });
    }

    // Get user + rooms
    const userMatch = url.pathname.match(/^\/users\/([a-z0-9-]+)$/i);
    if (userMatch && request.method === 'GET') {
      const userId = userMatch[1];
      const rows = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', userId)
        .toArray();
      if (!rows.length) {
        return Response.json({ error: 'User not found' }, { status: 404 });
      }
      const user = this.normalizeUser(rows[0]);
      const rooms = this.getRoomsForUser(user.id);
      return Response.json({ user, limits: getPlanLimits(user.plan), rooms });
    }

    // Activate 7-day Pro Trial (once per Google account)
    const trialMatch = url.pathname.match(/^\/users\/([a-z0-9-]+)\/trial$/i);
    if (trialMatch && request.method === 'POST') {
      const userId = trialMatch[1];
      const rows = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', userId)
        .toArray();
      if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 });

      const user = this.normalizeUser(rows[0]);
      if (user.plan === 'pro') {
        return Response.json({ error: 'Ya tienes el plan Pro activo.' }, { status: 400 });
      }
      if (user.trialUsed) {
        return Response.json({ error: 'Ya utilizaste tu prueba gratuita de 7 días.' }, { status: 400 });
      }
      if (user.plan === 'none') {
        return Response.json({ error: 'Por ahora no hay pruebas gratis para cuentas nuevas. Los planes de pago se abrirán pronto.' }, { status: 403 });
      }

      const trialEndsAt = Date.now() + TRIAL_DURATION_MS;
      this.ctx.storage.sql.exec(
        "UPDATE users SET plan = 'trial', trial_ends_at = ?, trial_used = 1 WHERE id = ?",
        trialEndsAt,
        user.id
      );

      const updated = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', user.id)
        .one();
      return Response.json({
        ok: true,
        user: this.normalizeUser(updated),
        limits: getPlanLimits('trial'),
      });
    }

    // Update user plan from verified billing webhook (with idempotency + event ordering)
    const planMatch = url.pathname.match(/^\/users\/([a-z0-9-]+)\/plan$/i);
    if (planMatch && request.method === 'POST') {
      const userId = planMatch[1];
      const body = (await request.json().catch(() => ({}))) as {
        plan?: PlanId;
        billingCustomerId?: string;
        eventId?: string;
        occurredAt?: number;
        subscriptionId?: string;
        subscriptionStatus?: string;
        manageUrl?: string | null;
        cancelUrl?: string | null;
        periodStartsAt?: number | null;
      };
      if (body.plan !== 'none' && body.plan !== 'free' && body.plan !== 'pro') {
        return Response.json({ error: 'Invalid plan' }, { status: 400 });
      }

      if (!this.ctx.storage.sql.exec('SELECT 1 FROM users WHERE id = ?', userId).toArray().length) {
        return Response.json({ error: 'User not found' }, { status: 404 });
      }

      const now = Date.now();
      const eventId = typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId.trim().slice(0, 128) : null;
      const occurredAt = Number.isFinite(body.occurredAt) ? Number(body.occurredAt) : now;

      if (eventId) {
        const seen = this.ctx.storage.sql
          .exec<{ event_id: string }>('SELECT event_id FROM billing_events WHERE event_id = ?', eventId)
          .toArray();
        if (seen.length > 0) {
          return Response.json({ ok: true, duplicate: true });
        }
      }

      const subscriptionId = body.subscriptionId || `user:${userId}`;
      const existing = this.ctx.storage.sql
        .exec<{ occurred_at: number; manage_url: string | null; cancel_url: string | null }>(
          'SELECT occurred_at, manage_url, cancel_url FROM subscriptions WHERE subscription_id = ?',
          subscriptionId
        )
        .toArray()[0];
      const stale = Boolean(existing && occurredAt < existing.occurred_at);

      if (!stale) {
        this.ctx.storage.sql.exec(
          `INSERT INTO subscriptions (subscription_id, user_id, status, occurred_at, manage_url, cancel_url, period_starts_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(subscription_id) DO UPDATE SET
             user_id = excluded.user_id,
             status = excluded.status,
             occurred_at = excluded.occurred_at,
             manage_url = excluded.manage_url,
             cancel_url = excluded.cancel_url,
             period_starts_at = COALESCE(excluded.period_starts_at, subscriptions.period_starts_at)`,
          subscriptionId,
          userId,
          body.subscriptionStatus ?? '',
          occurredAt,
          this.sanitizePaddleUrl(body.manageUrl) ?? existing?.manage_url ?? null,
          this.sanitizePaddleUrl(body.cancelUrl) ?? existing?.cancel_url ?? null,
          body.periodStartsAt ?? null
        );
        this.ctx.storage.sql.exec(
          'UPDATE users SET plan = ?, billing_customer_id = COALESCE(?, billing_customer_id) WHERE id = ?',
          this.isPaying(userId) ? 'pro' : signupPlan(),
          body.billingCustomerId ?? null,
          userId
        );
      }

      if (eventId) {
        this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO billing_events (event_id, received_at) VALUES (?, ?)',
          eventId,
          now
        );
        // Keep the idempotency log bounded (90 days)
        this.ctx.storage.sql.exec('DELETE FROM billing_events WHERE received_at < ?', now - 90 * 24 * 60 * 60 * 1000);
      }

      return Response.json(stale ? { ok: true, stale: true } : { ok: true });
    }

    // Refund or dispute of a subscription, from a verified billing webhook. Safe to repeat.
    const adjustMatch = url.pathname.match(/^\/subscriptions\/([a-z0-9_-]+)\/adjustment$/i);
    if (adjustMatch && request.method === 'POST') {
      const id = adjustMatch[1];
      const { refunded, occurredAt } = (await request.json()) as { refunded: boolean; occurredAt: number };
      const sub = this.ctx.storage.sql
        .exec<{ user_id: string; status: string; adjusted_at: number | null }>(
          'SELECT user_id, status, adjusted_at FROM subscriptions WHERE subscription_id = ?',
          id
        )
        .toArray()[0];
      if (!sub) return Response.json({ error: 'Subscription not found' }, { status: 404 });

      if (occurredAt >= (sub.adjusted_at ?? 0)) {
        this.ctx.storage.sql.exec(
          'UPDATE subscriptions SET refunded_at = ?, adjusted_at = ? WHERE subscription_id = ?',
          refunded ? occurredAt : null,
          occurredAt,
          id
        );
        this.ctx.storage.sql.exec(
          'UPDATE users SET plan = ? WHERE id = ?',
          this.isPaying(sub.user_id) ? 'pro' : signupPlan(),
          sub.user_id
        );
      }
      // Still open in Paddle although its money was returned: it would charge again
      return Response.json({ ok: true, shouldCancel: refunded && sub.status !== 'canceled' && !this.isPaying(sub.user_id, id) });
    }

    // Update user display name and/or custom avatar photo
    const profileMatch = url.pathname.match(/^\/users\/([a-z0-9-]+)\/(?:name|profile)$/i);
    if (profileMatch && request.method === 'POST') {
      const userId = profileMatch[1];
      const body = (await request.json().catch(() => ({}))) as {
        name?: string;
        avatarUrl?: string | null;
        resetAvatar?: boolean;
      };

      const existing = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', userId)
        .toArray();
      if (!existing.length) return Response.json({ error: 'User not found' }, { status: 404 });

      const cleanName = body.name !== undefined ? String(body.name).trim().slice(0, 32) : existing[0].name;
      if (!cleanName || cleanName.length < 2) {
        return Response.json({ error: 'Nombre inválido' }, { status: 400 });
      }

      let nextAvatar = existing[0].avatar_url;
      let setCustomAvatar: number | null = null;
      if (body.resetAvatar) {
        nextAvatar = null;
        setCustomAvatar = 0;
      } else if (typeof body.avatarUrl === 'string' && body.avatarUrl.length > 0) {
        if (!/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]{16,65000}$/.test(body.avatarUrl)) {
          return Response.json({ error: 'Formato de foto de perfil inválido' }, { status: 400 });
        }
        nextAvatar = body.avatarUrl;
        setCustomAvatar = 1;
      }

      this.ctx.storage.sql.exec(
        'UPDATE users SET name = ?, avatar_url = ? WHERE id = ?',
        cleanName,
        nextAvatar,
        userId
      );

      const prevOv = this.ctx.storage.sql
        .exec<{ custom_name: number; custom_avatar: number }>(
          'SELECT custom_name, custom_avatar FROM user_profile_overrides WHERE user_id = ?',
          userId
        )
        .toArray()[0];
      const nextCustomName = body.name !== undefined ? 1 : (prevOv?.custom_name ?? 0);
      const nextCustomAvatar = setCustomAvatar !== null ? setCustomAvatar : (prevOv?.custom_avatar ?? 0);

      this.ctx.storage.sql.exec(
        `INSERT INTO user_profile_overrides (user_id, custom_name, custom_avatar)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           custom_name = excluded.custom_name,
           custom_avatar = excluded.custom_avatar`,
        userId,
        nextCustomName,
        nextCustomAvatar
      );

      const updated = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', userId)
        .one();
      return Response.json({ ok: true, user: this.normalizeUser(updated) });
    }

    // Register room under user account (enforces plan maxRooms)
    if (url.pathname === '/rooms' && request.method === 'POST') {
      const body = (await request.json()) as {
        userId: string;
        roomId: string;
        title: string;
        adminToken: string;
      };
      const rows = this.ctx.storage.sql
        .exec<UserRow>('SELECT * FROM users WHERE id = ?', body.userId)
        .toArray();
      if (!rows.length) return Response.json({ error: 'User not found' }, { status: 404 });

      const user = this.normalizeUser(rows[0]);
      const limits = getPlanLimits(user.plan);
      const currentRooms = this.getRoomsForUser(user.id);

      if (user.plan === 'none') {
        return Response.json(
          {
            error: 'Por ahora no se pueden crear salas con cuentas nuevas. Los planes de pago se abrirán pronto.',
            code: 'NO_PLAN',
          },
          { status: 403 }
        );
      }
      if (currentRooms.length >= limits.maxRooms) {
        return Response.json(
          {
            error: `Tu plan ${limits.label} permite máximo ${limits.maxRooms} ${limits.maxRooms === 1 ? 'sala' : 'salas'}. Elimina una sala o mejora a Pro.`,
            code: 'PLAN_LIMIT_ROOMS',
          },
          { status: 403 }
        );
      }

      this.ctx.storage.sql.exec(
        'INSERT INTO rooms (id, owner_user_id, title, admin_token, created_at) VALUES (?, ?, ?, ?, ?)',
        body.roomId,
        user.id,
        body.title,
        body.adminToken,
        Date.now()
      );
      return Response.json({ ok: true });
    }

    // Is this room registered, and to whom? (rooms use it to adopt their owner or lock themselves after a delete)
    const existsMatch = url.pathname.match(/^\/rooms\/([a-z0-9-]+)\/exists$/i);
    if (existsMatch && request.method === 'GET') {
      const rows = this.ctx.storage.sql
        .exec<{ owner_user_id: string; email: string | null }>(
          'SELECT r.owner_user_id, u.email FROM rooms r LEFT JOIN users u ON u.id = r.owner_user_id WHERE r.id = ?',
          existsMatch[1]
        )
        .toArray();
      if (!rows.length) return Response.json({ exists: false });
      return Response.json({ exists: true, ownerUserId: rows[0].owner_user_id, ownerEmail: rows[0].email ?? undefined });
    }

    // Replace a room's mod list in the reverse index (sent by the room after every change)
    const modsMatch = url.pathname.match(/^\/rooms\/([a-z0-9-]+)\/mods$/i);
    if (modsMatch && request.method === 'PUT') {
      const roomId = modsMatch[1];
      const body = (await request.json().catch(() => ({}))) as { mods?: Array<{ email?: string; level?: string }> };
      this.ctx.storage.sql.exec('DELETE FROM room_mods WHERE room_id = ?', roomId);
      for (const m of (body.mods ?? []).slice(0, 500)) {
        if (typeof m.email !== 'string' || typeof m.level !== 'string') continue;
        this.ctx.storage.sql.exec(
          'INSERT OR REPLACE INTO room_mods (room_id, email, level) VALUES (?, ?, ?)',
          roomId,
          m.email.trim().toLowerCase(),
          m.level
        );
      }
      return Response.json({ ok: true });
    }

    // Rooms where this email is a mod, with the streamer's display name (never their email)
    if (url.pathname === '/mod-rooms' && request.method === 'GET') {
      const email = (url.searchParams.get('email') || '').trim().toLowerCase();
      if (!email) return Response.json({ rooms: [] });
      const rows = this.ctx.storage.sql
        .exec<{ id: string; title: string; level: string; owner_name: string | null }>(
          `SELECT r.id, r.title, m.level, u.name AS owner_name
             FROM room_mods m
             JOIN rooms r ON r.id = m.room_id
             LEFT JOIN users u ON u.id = r.owner_user_id
            WHERE m.email = ?
            ORDER BY r.created_at DESC
            LIMIT 100`,
          email
        )
        .toArray();
      return Response.json({
        rooms: rows.map((r) => ({ id: r.id, title: r.title, level: r.level, ownerName: r.owner_name || 'Streamer' })),
      });
    }

    // Delete room owned by user
    const delMatch = url.pathname.match(/^\/rooms\/([a-z0-9-]+)$/i);
    if (delMatch && request.method === 'DELETE') {
      const roomId = delMatch[1];
      const userId = url.searchParams.get('userId') || '';
      this.ctx.storage.sql.exec(
        'DELETE FROM rooms WHERE id = ? AND owner_user_id = ?',
        roomId,
        userId
      );
      const stillThere = this.ctx.storage.sql.exec('SELECT 1 FROM rooms WHERE id = ?', roomId).toArray().length > 0;
      if (!stillThere) this.ctx.storage.sql.exec('DELETE FROM room_mods WHERE room_id = ?', roomId);
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }
}
