import { FundingView } from '@/components/console/FundingView';
import { loadRpc } from '@/lib/load';
import type { OpsCards } from '@/lib/types';

export const dynamic = 'force-dynamic';

const EMPTY: OpsCards = {
  cards: [],
  stats: {
    new_balance: 0,
    new_count: 0,
    total_cards: 0,
    assigned_balance: 0,
    assigned_accounts: 0,
    spend: 0,
    loss: 0,
    loss_accounts: 0,
  },
};

export default async function FundingPage() {
  const { data, error } = await loadRpc<OpsCards>('dd_ops_cards');
  return <FundingView initial={data ?? EMPTY} initialError={error} />;
}
