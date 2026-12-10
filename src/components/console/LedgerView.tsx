'use client';

import type { OpsLedger, OpsLedgerRow } from '@/lib/types';
import { ErrorNote, ledgerKindClasses } from './ui';
import { usePaged } from './Pager';
import { useLive } from './useLive';

const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle whitespace-nowrap';

function money2(n: number): string {
  return '$' + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Signed delta: spend shows negative, refund positive, zero-effect events show a dash.
function delta(r: OpsLedgerRow): string {
  const a = Number(r.amount);
  if (a === 0) return '—';
  return (a > 0 ? '+' : '−') + money2(Math.abs(a));
}

const KIND_LABEL: Record<OpsLedgerRow['kind'], string> = {
  assigned: 'Assigned',
  spent: 'Spent',
  refunded: 'Refunded',
  hold: 'Hold',
  loss: 'Loss',
  adjust: 'Adjust',
};

export function LedgerView({ initial, initialError }: { initial: OpsLedger; initialError: string }) {
  const { data, error } = useLive<OpsLedger>('dd_ops_ledger', undefined, initial, initialError, 15000);
  const rows = data.rows ?? [];
  const { shown, pager } = usePaged(rows, '', 50);

  return (
    <>
      <div className="mb-4 flex items-center gap-3">
        <a
          href="/funding"
          className="inline-flex min-h-[32px] items-center border border-edge bg-raised px-3 font-mono text-[12px] text-soft hover:text-fg"
        >
          ← Cards
        </a>
        <h1 className="font-display text-[22px] font-bold tracking-tight text-fg">Ledger</h1>
      </div>
      <ErrorNote message={error} />

      <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
        <table className="w-full min-w-[1080px] border-collapse">
          <thead>
            <tr>
              <th className={DS_TH}><span className={DS_TH_INNER}>#</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Time</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Event</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Account</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Card</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Order</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Client</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Amount</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Card bal</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Acct bal</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Note</span></th>
              <th className={DS_TH}><span className={DS_TH_INNER}>Hash</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td className="border-b border-line px-2.5 py-10 text-center font-mono text-muted" colSpan={12}>
                  no entries yet
                </td>
              </tr>
            ) : (
              shown.map((r) => (
                <tr key={r.id} className="even:bg-panel/40 hover:bg-raised">
                  <td className={`${DS_TD} font-mono text-muted`}>{r.seq}</td>
                  <td className={`${DS_TD} font-mono text-muted`}>{r.at}</td>
                  <td className={DS_TD}>
                    <span className={`inline-block border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${ledgerKindClasses(r.kind)}`}>
                      {KIND_LABEL[r.kind] ?? r.kind}
                    </span>
                  </td>
                  <td className={`${DS_TD} font-mono text-soft`}>{r.account_label ?? '—'}</td>
                  <td className={`${DS_TD} font-mono text-soft`}>{r.card_mask ?? '—'}</td>
                  <td className={`${DS_TD} font-mono text-soft`}>{r.dd_number ?? '—'}</td>
                  <td className={`${DS_TD} font-mono text-soft`} title={r.client_name ?? undefined}>{r.client_name ?? '—'}</td>
                  <td className={`${DS_TD} font-mono font-semibold ${Number(r.amount) < 0 ? 'text-bad' : Number(r.amount) > 0 ? 'text-good' : 'text-muted'}`}>{delta(r)}</td>
                  <td className={`${DS_TD} font-mono`}>{r.balance_after == null ? '—' : money2(Number(r.balance_after))}</td>
                  <td className={`${DS_TD} font-mono text-soft`}>{r.account_balance_after == null ? '—' : money2(Number(r.account_balance_after))}</td>
                  <td className={`${DS_TD} font-mono text-muted`} title={r.note ?? undefined}>{r.note ?? '—'}</td>
                  <td className={`${DS_TD} font-mono text-[11px] text-muted`} title={r.hash}>{r.hash}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {pager}
      </div>
    </>
  );
}
