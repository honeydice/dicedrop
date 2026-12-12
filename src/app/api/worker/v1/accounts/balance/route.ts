import { NextResponse } from 'next/server';
import { apiError, authenticate, fromDbError } from '@/lib/apiAuth';

export const dynamic = 'force-dynamic';

/**
 * POST /api/worker/v1/accounts/balance
 *   { "account_label": "AA047", "balance": 48.53 }
 * A box reports an account's live Amazon gift-card balance (read-only). DiceDrop reconciles its records
 * and books any drop since the last redeem as a Prime charge.
 */
export async function POST(req: Request) {
  try {
    const auth = authenticate(req);
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return apiError(400, 'invalid_json', 'The request body must be JSON.');
    }
    const label = typeof body.account_label === 'string' ? body.account_label.trim() : '';
    const balance = typeof body.balance === 'number' ? body.balance : Number(body.balance);
    if (!label || !Number.isFinite(balance)) {
      return apiError(422, 'missing_fields', 'Send "account_label" and a numeric "balance".');
    }

    const activity = Array.isArray(body.activity) ? body.activity : [];
    const { data, error } = await auth.db.rpc('dd_worker_balance_report', {
      p_token: auth.key,
      p_account_label: label,
      p_balance: balance,
      p_activity: activity,
    });
    if (error) return fromDbError(error);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return apiError(500, 'server_error', 'Something went wrong.');
  }
}
