import { NextResponse } from 'next/server';
import { apiError, authenticate, fromDbError } from '@/lib/apiAuth';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/worker/v1/orders/{id}/return
 * The box reports what Amazon shows for an in-progress return: state ('in_progress' | 'completed'),
 * an optional screenshot (sent when completed), and a short sample of the words it read.
 */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  try {
    const auth = authenticate(req);
    if (!auth.ok) return auth.response;
    if (!UUID.test(params.id)) return apiError(404, 'not_found', 'No order with that id.');

    let body: Record<string, unknown> = {};
    try {
      const parsed = (await req.json()) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      // An empty body is fine.
    }

    const { data, error } = await auth.db.rpc('dd_worker_return_report', { p_token: auth.key, p_order: params.id, p: body });
    if (error) return fromDbError(error);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return apiError(500, 'server_error', 'Something went wrong.');
  }
}
