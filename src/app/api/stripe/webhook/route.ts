import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/stripe/webhook
 * Stripe fires this when a payment completes. On a paid Checkout Session we grant the matching credit
 * package to the client named in client_reference_id (the workspace id). Verified by Stripe signature;
 * the grant RPC is further protected by a server-only secret and is idempotent on the Stripe session id.
 */
export async function POST(req: Request) {
  const whSecret = process.env.STRIPE_WEBHOOK_SECRET ?? '';
  const grantSecret = process.env.STRIPE_GRANT_SECRET ?? '';
  const raw = await req.text();
  const sigHeader = req.headers.get('stripe-signature') ?? '';

  // --- verify the Stripe signature (t=timestamp,v1=hmac of `${t}.${body}`) ---
  if (!whSecret) return NextResponse.json({ error: 'not configured' }, { status: 500 });
  const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=')) as [string, string][]);
  const ts = parts.t;
  const v1 = parts.v1;
  if (!ts || !v1) return NextResponse.json({ error: 'bad signature' }, { status: 400 });
  // reject timestamps outside a 5-minute window
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return NextResponse.json({ error: 'stale' }, { status: 400 });
  const expected = crypto.createHmac('sha256', whSecret).update(`${ts}.${raw}`).digest('hex');
  let ok = false;
  try {
    ok = expected.length === v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
  } catch {
    ok = false;
  }
  if (!ok) return NextResponse.json({ error: 'bad signature' }, { status: 400 });

  // --- handle the event ---
  let event: { type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'bad json' }, { status: 400 });
  }

  if (event.type === 'checkout.session.completed') {
    const s = (event.data?.object ?? {}) as Record<string, unknown>;
    const paid = s.payment_status === 'paid' || s.status === 'complete';
    const workspace = typeof s.client_reference_id === 'string' ? s.client_reference_id : null;
    const amountCents = typeof s.amount_total === 'number' ? s.amount_total : null;
    const currency = typeof s.currency === 'string' ? s.currency : 'usd';
    const ref = typeof s.id === 'string' ? s.id : null;

    if (paid && workspace && amountCents) {
      try {
        const supabase = createClient();
        const { data, error } = await supabase.rpc('dd_stripe_grant_credits', {
          p_secret: grantSecret,
          p_workspace: workspace,
          p_amount_cents: amountCents,
          p_ref: ref,
          p_currency: currency,
        });
        // Always 200 so Stripe doesn't retry; log the outcome for inspection.
        console.log('[stripe] grant', { workspace, amountCents, ref, result: error ? error.message : data });
      } catch (e) {
        console.error('[stripe] grant failed', e);
      }
    } else {
      console.log('[stripe] checkout completed but not granted', { paid, workspace, amountCents });
    }
  }

  return NextResponse.json({ received: true });
}
