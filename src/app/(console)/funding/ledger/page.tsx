import { LedgerView } from '@/components/console/LedgerView';
import { loadRpc } from '@/lib/load';
import type { OpsLedger } from '@/lib/types';

export const dynamic = 'force-dynamic';

const EMPTY: OpsLedger = { rows: [] };

export default async function LedgerPage() {
  const { data, error } = await loadRpc<OpsLedger>('dd_ops_ledger');
  return <LedgerView initial={data ?? EMPTY} initialError={error} />;
}
