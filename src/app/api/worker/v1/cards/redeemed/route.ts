import { NextResponse } from 'next/server';
import { apiError, authenticate, fromDbError } from '@/lib/apiAuth';

export const dynamic = 'force-dynamic';

/**
 * POST /api/worker/v1/cards/redeemed
 *   { "job": "<uuid>", "phase": "start" }                     — the box picked the job up
 *   { "job": "<uuid>", "ok": true,  "balance": 11.47, "message": "added" }
 *   { "job": "<uuid>", "ok": false, "error": "..." }
 * A box reports progress/result of loading a gift card onto an account (no order).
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
    const job = typeof body.job === 'string' ? body.job.trim() : '';
    if (!job) return apiError(422, 'missing_fields', 'Send the redeem job id as "job".');

    const { data, error } = await auth.db.rpc('dd_worker_redeem_report', { p_token: auth.key, p_job: job, p: body });
    if (error) return fromDbError(error);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return apiError(500, 'server_error', 'Something went wrong.');
  }
}
