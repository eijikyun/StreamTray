import { signupPlan, type PlanId } from '../config/plans';
import { getSessionUserId } from '../security/session';
import { constantTimeEqual, securityHeaders } from '../security/validation';
import type { Env } from '../types';
import { getRegistryStub } from './auth';

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return Array.from(sigBuf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify Paddle Billing v2 webhook signature (`Paddle-Signature: ts=...;h1=...`).
 * Includes replay protection (rejects timestamps older than 5 minutes).
 */
async function verifyPaddleSignature(secret: string, rawBody: string, header: string): Promise<boolean> {
  let ts = '';
  const signatures: string[] = []; // Paddle sends several h1 while the secret is being rotated
  for (const seg of header.split(';')) {
    const [k, v] = seg.split('=').map((x) => x.trim());
    if (k === 'ts' && v) ts = v;
    else if (k === 'h1' && v) signatures.push(v);
  }
  if (!ts || !signatures.length) return false;

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
    return false;
  }

  const expected = await hmacSha256Hex(secret, `${ts}:${rawBody}`);
  return signatures.some((h1) => constantTimeEqual(expected, h1));
}

const isSandbox = (env: Env) => env.PADDLE_ENV === 'sandbox' || Boolean(env.PADDLE_CLIENT_TOKEN?.startsWith('test_'));

type PaddleAdjustment = {
  action?: string;
  status?: string;
  type?: string;
  items?: Array<{ type?: string }>;
  subscription_id?: string | null;
};

/**
 * Refunds and disputes (`adjustment.*`). Paddle returns the money but leaves the subscription open, so we
 * remove Pro and, on a full refund, cancel it. A dispute only removes Pro: canceling can't be undone and
 * the dispute may be won (`chargeback_reverse` gives Pro back).
 */
async function handleAdjustment(env: Env, adj: PaddleAdjustment, occurredAt: number): Promise<Response> {
  const headers = securityHeaders();
  const isFull = adj.type === 'full' || Boolean(adj.items?.length && adj.items.every((i) => i.type === 'full'));
  const refund = adj.action === 'refund' && isFull;
  const relevant = refund || adj.action === 'chargeback' || adj.action === 'chargeback_reverse';
  if (!adj.subscription_id || adj.status !== 'approved' || !relevant) {
    return Response.json({ ok: true, ignored: true }, { headers });
  }

  const id = encodeURIComponent(adj.subscription_id);
  const res = await getRegistryStub(env).fetch(`https://registry/subscriptions/${id}/adjustment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refunded: adj.action !== 'chargeback_reverse', occurredAt }),
  });
  if (!res.ok) return Response.json({ error: 'Refund not applied' }, { status: 500, headers });

  const { shouldCancel } = (await res.json()) as { shouldCancel: boolean };
  if (!refund || !shouldCancel) return Response.json({ ok: true }, { headers });
  if (!env.PADDLE_API_KEY) return Response.json({ ok: true, cancelManually: true }, { headers });

  const cancelRes = await fetch(`https://${isSandbox(env) ? 'sandbox-' : ''}api.paddle.com/subscriptions/${id}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.PADDLE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ effective_from: 'immediately' }),
    signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  // Not canceled: Paddle sends the event again and we retry (once `subscription.canceled` arrives, we don't)
  if (!cancelRes?.ok) return Response.json({ error: 'Subscription not canceled' }, { status: 500, headers });
  return Response.json({ ok: true, canceled: true }, { headers });
}

/**
 * Modular Billing router powered by Paddle Billing v2.
 */
export async function handleBillingRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;

  // 1. Public client config for Paddle.js Overlay Checkout: GET /api/billing/config
  if (pathname === '/api/billing/config' && request.method === 'GET') {
    const enabled = Boolean(
      env.PADDLE_CLIENT_TOKEN && env.PADDLE_PRICE_MONTHLY && env.PADDLE_PRICE_YEARLY
    );
    const environment = isSandbox(env) ? 'sandbox' : 'production';

    return Response.json(
      {
        provider: 'paddle',
        enabled,
        environment,
        clientToken: enabled ? env.PADDLE_CLIENT_TOKEN : null,
        priceMonthly: enabled ? env.PADDLE_PRICE_MONTHLY : null,
        priceYearly: enabled ? env.PADDLE_PRICE_YEARLY : null,
      },
      { headers: securityHeaders() }
    );
  }

  // 2. Fallback redirect route if someone visits /api/billing/checkout directly
  if (pathname === '/api/billing/checkout' && request.method === 'GET') {
    const uid = await getSessionUserId(request, env);
    const cycle = url.searchParams.get('cycle') === 'yearly' ? 'yearly' : 'monthly';
    if (!uid) {
      return Response.redirect(
        `${url.origin}/api/auth/google?returnTo=${encodeURIComponent(`/dashboard?checkout=${cycle}`)}`,
        302
      );
    }
    return Response.redirect(`${url.origin}/dashboard?checkout=${cycle}`, 302);
  }

  // 3. Paddle Billing v2 Webhook: POST /api/billing/webhook
  if (pathname === '/api/billing/webhook' && request.method === 'POST') {
    const secret = env.PADDLE_WEBHOOK_SECRET || env.BILLING_WEBHOOK_SECRET;
    if (!secret) {
      return Response.json({ error: 'Unavailable' }, { status: 503 });
    }

    const rawBody = await request.text();
    const paddleSig = request.headers.get('paddle-signature') || '';
    const valid = await verifyPaddleSignature(secret, rawBody, paddleSig);
    if (!valid) {
      return Response.json({ error: 'Invalid signature' }, { status: 401 });
    }

    type PaddleEvent = {
      event_id?: string;
      event_type?: string;
      occurred_at?: string;
      data?: {
        id?: string;
        customer_id?: string;
        status?: string;
        custom_data?: { user_id?: string };
        current_billing_period?: { starts_at?: string } | null;
        management_urls?: {
          update_payment_method?: string;
          cancel?: string;
        };
      };
    };
    let payload: PaddleEvent | null = null;
    try {
      payload = JSON.parse(rawBody) as PaddleEvent;
    } catch {
      // handled below
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return Response.json({ error: 'Invalid event' }, { status: 400, headers: securityHeaders() });
    }

    const eventType = payload.event_type || '';
    const parsedOccurredAt = payload.occurred_at ? Date.parse(payload.occurred_at) : NaN;
    const occurredAt = Number.isFinite(parsedOccurredAt) ? parsedOccurredAt : Date.now();

    if (eventType === 'adjustment.created' || eventType === 'adjustment.updated') {
      return handleAdjustment(env, (payload.data ?? {}) as PaddleAdjustment, occurredAt);
    }

    const userId = payload.data?.custom_data?.user_id;
    const customerId = payload.data?.customer_id;

    // Only subscription lifecycle events change plan state (a one-off payment must not grant Pro); refunds arrive as adjustment.*, above.
    const SUBSCRIPTION_EVENTS = new Set([
      'subscription.created',
      'subscription.activated',
      'subscription.updated',
      'subscription.resumed',
      'subscription.paused',
      'subscription.past_due',
      'subscription.canceled',
    ]);

    if (!userId || !SUBSCRIPTION_EVENTS.has(eventType)) {
      return Response.json({ ok: true, ignored: true }, { headers: securityHeaders() });
    }

    const status = (payload.data?.status || '').toLowerCase();
    let nextPlan: PlanId | null = null;
    if (status === 'active' || status === 'trialing') {
      nextPlan = 'pro';
    } else if (
      status === 'paused' ||
      status === 'past_due' ||
      status === 'canceled' ||
      eventType === 'subscription.paused' ||
      eventType === 'subscription.past_due' ||
      eventType === 'subscription.canceled'
    ) {
      // Respect FREE_PLAN_OPEN: if free plan is closed, canceled Pro accounts return to 'none'
      nextPlan = signupPlan();
    }

    if (!nextPlan) {
      return Response.json({ ok: true, ignored: true }, { headers: securityHeaders() });
    }

    const periodStartsAt = Date.parse(payload.data?.current_billing_period?.starts_at ?? '');

    const reg = getRegistryStub(env);
    const planRes = await reg.fetch(`https://registry/users/${encodeURIComponent(userId)}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan: nextPlan,
        billingCustomerId: customerId,
        eventId: payload.event_id,
        occurredAt,
        subscriptionId: payload.data?.id,
        subscriptionStatus: status || eventType,
        periodStartsAt: Number.isFinite(periodStartsAt) ? periodStartsAt : null,
        manageUrl: payload.data?.management_urls?.update_payment_method ?? null,
        cancelUrl: payload.data?.management_urls?.cancel ?? null,
      }),
    });
    if (!planRes.ok) {
      // Not applied: anything but 2xx makes Paddle retry and show the failure in its panel
      return Response.json({ error: 'Plan not updated' }, { status: 500, headers: securityHeaders() });
    }

    return Response.json({ ok: true }, { headers: securityHeaders() });
  }

  return null;
}
