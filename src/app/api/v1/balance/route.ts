import { NextResponse } from 'next/server';
import { apiError, authenticate, fromDbError } from '@/lib/apiAuth';

export const dynamic = 'force-dynamic';

/** GET /api/v1/balance : this client's wallet (funds), order credits, and what is waiting to be bought. */
export async function GET(req: Request) {
  try {
    const auth = authenticate(req);
    if (!auth.ok) return auth.response;
    const { data, error } = await auth.db.rpc('dd_api_balance', { p_key: auth.key });
    if (error) return fromDbError(error);
    return NextResponse.json(data ?? {}, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return apiError(500, 'server_error', 'Something went wrong.');
  }
}
