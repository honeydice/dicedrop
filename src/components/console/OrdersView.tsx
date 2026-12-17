'use client';

import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { money, timeAgo } from '@/lib/format';
import type { OpsOrder, OpsOrders, OrderStatus } from '@/lib/types';
import { AccessHead, Badge, Card, CHIP, type ChipTone, ErrorNote, fieldSq, statusChipClasses } from './ui';

// Order statuses mapped onto the shared status palette (green/blue/amber/red/grey).
const STATUS_TONE: Record<string, ChipTone> = {
  pending: 'pink',
  funding: 'warn',
  ordering: 'warn',
  ordered: 'accent',
  shipped: 'violet',
  delivered: 'good',
  issue: 'bad',
  held: 'warn',
  cancelled: 'muted',
};
import { usePaged } from './Pager';
import { useLive, useNow } from './useLive';

const LOOK: Record<OrderStatus, { fg: string; bg: string }> = {
  pending: { fg: 'var(--st-pending-fg)', bg: 'var(--st-pending-bg)' },
  funding: { fg: 'var(--st-ordering-fg)', bg: 'var(--st-ordering-bg)' },
  ordering: { fg: 'var(--st-ordering-fg)', bg: 'var(--st-ordering-bg)' },
  ordered: { fg: 'var(--st-ordered-fg)', bg: 'var(--st-ordered-bg)' },
  shipped: { fg: 'var(--st-shipped-fg)', bg: 'var(--st-shipped-bg)' },
  delivered: { fg: 'var(--st-delivered-fg)', bg: 'var(--st-delivered-bg)' },
  issue: { fg: 'var(--st-issue-fg)', bg: 'var(--st-issue-bg)' },
  held: { fg: 'var(--st-held-fg)', bg: 'var(--st-held-bg)' },
  cancelled: { fg: 'var(--st-cancelled-fg)', bg: 'var(--st-cancelled-bg)' },
};

type TabId = 'all' | 'pending' | 'waiting' | 'ordering' | 'ordered' | 'shipped' | 'delivered' | 'issue' | 'flagged';

/** Solid status colors for the row label: pink pending, yellow ordering, blue ordered, green delivered. */
const PILL: Record<string, { bg: string; fg: string }> = {
  pending: { bg: '#f9a8d4', fg: '#500724' },
  funding: { bg: '#fbbf24', fg: '#422006' },
  ordering: { bg: '#fde047', fg: '#422006' },
  ordered: { bg: '#60a5fa', fg: '#0b1f44' },
  shipped: { bg: '#c4b5fd', fg: '#2e1065' },
  delivered: { bg: '#4ade80', fg: '#052e16' },
  issue: { bg: '#dc2626', fg: '#ffffff' },
  held: { bg: '#cbd5e1', fg: '#1e293b' },
  cancelled: { bg: '#94a3b8', fg: '#0f172a' },
};

const TABS: { id: TabId; label: string; dot: string }[] = [
  { id: 'all', label: 'All', dot: 'var(--st-all-fg)' },
  { id: 'pending', label: 'Pending', dot: PILL.pending.bg },
  { id: 'waiting', label: 'Waiting', dot: PILL.pending.bg },
  { id: 'ordering', label: 'Ordering', dot: PILL.ordering.bg },
  { id: 'ordered', label: 'Ordered', dot: PILL.ordered.bg },
  { id: 'shipped', label: 'Shipped', dot: PILL.shipped.bg },
  { id: 'delivered', label: 'Delivered', dot: PILL.delivered.bg },
  { id: 'issue', label: 'Issues', dot: PILL.issue.bg },
  // 0.57.1: everything the operator's attention badge counts (needs attention or no screenshot), whatever its status.
  { id: 'flagged', label: 'Flagged', dot: '#f97316' },
];

// Datasheet grid — Access-style blocky table: raised sticky headers, hard gridlines.
const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle';
// Square, flat action button for the expanded detail panel.
const DS_ACT = 'border border-edge bg-raised px-3 py-1.5 font-mono text-[12px] text-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-40';

/** Amazon's "I am human" box: nothing is wrong with the order, a person just has to tick it. Shown as HELP, and clients are not told. */
function needsHelp(o: OpsOrder): boolean {
  return o.status === 'issue' && o.issue_reason === 'Human check';
}

/** A client-billing rejection (not an operational issue): show it grey, keep it out of the red Issues view. */
function isUnfunded(o: OpsOrder): boolean {
  return o.status === 'issue' && (o.issue_reason === 'Insufficient funds' || o.issue_reason === 'Insufficient credits');
}
/** 0.57.1: the rows the attention badge counts — needs attention, or bought with no screenshot. */
function isFlagged(o: OpsOrder): boolean {
  return Boolean(o.needs_attention || o.no_screenshot_at);
}
/** Whether a row belongs under a tab. */
function inTab(o: OpsOrder, tab: TabId): boolean {
  if (tab === 'all') return true;
  if (tab === 'flagged') return isFlagged(o);
  return effStatus(o) === tab;
}
/** The status a row is filtered/counted under — billing rejections and account-waits sit apart. */
function effStatus(o: OpsOrder): string {
  if (isUnfunded(o)) return 'unfunded';
  if (isWaiting(o)) return 'waiting';
  return o.status;
}
/** Pending but no buyer account is free yet — still auto-retrying, so label it accurately. */
function isWaiting(o: OpsOrder): boolean {
  return o.status === 'pending' && o.run_note === 'Waiting for Account';
}
/** Amazon killed the order. The client is the only one who may re-send it — we never re-order it from
 *  our end (the credit + wallet were already auto-refunded). Our own cancels do NOT match this. */
function isAmazonCancelled(o: OpsOrder): boolean {
  const r = (o.issue_reason ?? '').toLowerCase();
  return r.startsWith('cancelled by amazon') || r.startsWith('canceled by amazon');
}

/** Closed for an invalid shipping address. The order is dead on our side: no retry, no re-order. The client was
 *  told at once and sends a new order with the corrected address. */
function isInvalidAddress(o: OpsOrder): boolean {
  return (o.issue_reason ?? '').toLowerCase().startsWith('invalid address');
}

/** A closed order whose exact cause is known gets that cause as its label, in grey: "cancelled by amazon",
 *  "cancelled by user" (the client cancelled before it was on an account), "invalid address". Any other closed
 *  order keeps the plain status. Returns '' when there is no exact label. */
function closedLabel(o: OpsOrder): string {
  if (isInvalidAddress(o)) return 'invalid address';
  if (isAmazonCancelled(o)) return 'cancelled by amazon';
  if (o.status === 'cancelled' && (o.issue_reason ?? '').toLowerCase().startsWith('cancelled by user')) return 'cancelled by user';
  return '';
}

/** The order was placed on Amazon (it has a placed time or an Amazon number). From then on it is never retried or
 *  sent to another account from here, whatever state it is in, so nothing is ever ordered twice. */
function wasPlaced(o: OpsOrder): boolean {
  return Boolean(o.placed_at || o.amazon_order_id);
}

/** Placed, but the account does not show it. Reads "ordered" first, then what is wrong. */
function isOrderedNotFound(o: OpsOrder): boolean {
  return o.status === 'issue' && (o.issue_reason ?? '') === 'Not found on Amazon';
}

/** How a reason reads on screen. The stored reason stays as it is; only the wording changes. */
function showReason(text: string | null | undefined): string {
  return (text ?? '').replace(/^Not found on Amazon/, 'Ordered · not found on account');
}

type Action = 'retry' | 'hold' | 'cancel';

function allowed(o: OpsOrder, action: Action): boolean {
  // Amazon-cancelled orders are the client's to re-send, never ours — no operator order-actions at all.
  if (isAmazonCancelled(o)) return false;
  if (isInvalidAddress(o)) return false;
  if (action === 'retry') return !wasPlaced(o) && (o.status === 'issue' || o.status === 'held' || o.status === 'cancelled' || o.stuck);
  if (action === 'hold') return o.status === 'pending' || o.status === 'issue';
  return o.status !== 'shipped' && o.status !== 'delivered' && o.status !== 'cancelled';
}

function matches(o: OpsOrder, q: string): boolean {
  if (!q) return true;
  return [o.title, o.dd_number, o.order_number, o.amazon_order_id, o.buyer_name, o.buyer_username, o.store_code, o.account_label, o.box_name, o.client_name, o.asin]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(q);
}

const EMPTY: OpsOrders = {
  orders: [],
  total_orders: 0,
  spent_today: 0,
  pending_count: 0,
  pending_missing_cost: 0,
  pending_cogs: 0,
  pending_tax: 0,
  clients: [],
};

/** The first part of a listing title: up to the first separator, at most 48 characters. */
function shortTitle(title: string): string {
  const head = title.split(/\s[|–—-]\s|\s-(?=\S)|[|,]/)[0].trim() || title;
  return head.length > 48 ? `${head.slice(0, 47).trimEnd()}…` : head;
}

function expected(estimate: string): string {
  return estimate.replace(/^(Arriving|Now expected|Expected|Delivery estimate)\s*(by\s+)?:?\s*/i, '').trim() || estimate;
}

export function OrdersView({ initial, initialError }: { initial: OpsOrders | null; initialError: string }) {
  const [client, setClient] = useState('');
  const args = useMemo(() => ({ p_client: client || null }), [client]);
  const { data: raw, error, setError, refresh, supabase } = useLive<OpsOrders | null>('dd_ops_orders', args, initial, initialError, 30000);
  const data = raw ?? EMPTY;
  const now = useNow();

  const [tab, setTab] = useState<TabId>('all');
  const [showHidden, setShowHidden] = useState(false);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState('');
  const [busy, setBusy] = useState('');
  const [shot, setShot] = useState<{ title: string; taken_at: string; note: string | null; image: string; photo?: string; photo_at?: string } | null>(null);
  const [live, setLive] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Live updates: any change to any order refreshes the list.
  useEffect(() => {
    const schedule = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void refresh(), 400);
    };
    const channel = supabase
      .channel('ops-orders')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, schedule)
      .subscribe((status) => setLive(status === 'SUBSCRIBED'));
    return () => {
      if (timer.current) clearTimeout(timer.current);
      void supabase.removeChannel(channel);
    };
  }, [supabase, refresh]);

  const q = query.trim().toLowerCase();
  const matched = useMemo(() => data.orders.filter((o) => matches(o, q)), [data.orders, q]);
  // Hidden orders leave the queue unless "Hidden" is on. They are never deleted, just tucked away.
  const hiddenCount = useMemo(() => matched.filter((o) => o.hidden_at).length, [matched]);
  const searched = useMemo(() => matched.filter((o) => (showHidden ? !!o.hidden_at : !o.hidden_at)), [matched, showHidden]);
  const rows = useMemo(() => searched.filter((o) => inTab(o, tab)), [searched, tab]);
  const { shown, pager } = usePaged(rows, tab, 50);

  // Recheck: where the VPS is, read every 3 seconds until it is done (10 minutes at most).
  const [recheck, setRecheck] = useState<Record<string, { step: string; done: boolean }>>({});
  const watchRecheck = async (id: string) => {
    setRecheck((r) => ({ ...r, [id]: { step: 'asked · waiting for the VPS to pick it up', done: false } }));
    for (let i = 0; i < 200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const { data: st } = await supabase.rpc('dd_ops_recheck_status', { p_order: id });
      const s = st as { step: string; done: boolean } | null;
      if (!s) continue;
      setRecheck((r) => ({ ...r, [id]: { step: s.step || 'working', done: Boolean(s.done) } }));
      if (s.done) {
        await refresh();
        return;
      }
    }
  };

  // 0.57.2: "retry screenshot" — ask the account to look again and follow it every 3 seconds, ending with the reason when it fails.
  const [shotRetry, setShotRetry] = useState<Record<string, { step: string; done: boolean; ok: boolean }>>({});
  const retryShot = async (o: OpsOrder) => {
    setShotRetry((r) => ({ ...r, [o.id]: { step: 'asking ' + (o.account_label ?? 'the account') + ' to look again', done: false, ok: false } }));
    const { data: started, error: startError } = await supabase.rpc('dd_ops_screenshot_retry', { p_order: o.id });
    if (startError) {
      setShotRetry((r) => ({ ...r, [o.id]: { step: startError.message, done: true, ok: false } }));
      return;
    }
    const st0 = started as { busy?: boolean } | null;
    if (st0?.busy) setShotRetry((r) => ({ ...r, [o.id]: { step: 'asked · the account is busy with another job, it looks right after', done: false, ok: false } }));
    for (let i = 0; i < 220; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const { data: st } = await supabase.rpc('dd_ops_screenshot_retry_status', { p_order: o.id });
      const s = st as { step: string; done: boolean; ok: boolean } | null;
      if (!s) continue;
      setShotRetry((r) => ({ ...r, [o.id]: { step: s.step || 'working', done: Boolean(s.done), ok: Boolean(s.ok) } }));
      if (s.done) {
        await refresh();
        return;
      }
    }
  };

  const [confirmCancel, setConfirmCancel] = useState('');
  const act = async (order: OpsOrder, action: Action) => {
    setBusy(order.id);
    setError('');
    try {
      const { error: rpcError } = await supabase.rpc('dd_order_action', { p_order: order.id, p_action: action });
      if (rpcError) setError(rpcError.message);
      await refresh();
    } catch {
      setError('That did not go through. Try again.');
    } finally {
      setBusy('');
    }
  };

  const returnAct = async (order: OpsOrder, action: 'open' | 'complete' | 'clear') => {
    setBusy(order.id);
    setError('');
    try {
      const { error: rpcError } = await supabase.rpc('dd_ops_order_return', { p_order: order.id, p_action: action });
      if (rpcError) setError(rpcError.message);
      await refresh();
    } catch {
      setError('That did not go through. Try again.');
    } finally {
      setBusy('');
    }
  };

  const pendingTotal = Number(data.pending_cogs) + Number(data.pending_tax);
  const clientName = data.clients.find((c) => c.id === client)?.name;

  return (
    <>
      <AccessHead
        title="Orders"
        meta={`${rows.length} shown of ${data.total_orders}${data.total_orders > data.orders.length ? ` · latest ${data.orders.length} loaded` : ''}`}
        stats={[
          { label: 'Spent today', value: money(Number(data.spent_today)) },
          {
            label: 'Pending estimate',
            value: money(pendingTotal),
            tone: 'accent',
            hint: data.pending_missing_cost > 0 ? `${data.pending_missing_cost} waiting on a price` : undefined,
          },
          { label: 'Projected today', value: money(Number(data.spent_today) + pendingTotal) },
        ]}
      >
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:gap-2.5">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium uppercase tracking-wider" style={{ color: live ? 'rgb(var(--good))' : 'rgb(var(--muted))' }}>
            <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: live ? 'rgb(var(--good))' : 'rgb(var(--muted))' }} />
            {live ? 'Live' : 'Connecting'}
          </span>
          <div className="basis-32 sm:basis-40">
            <label htmlFor="client-filter" className="sr-only">
              Client
            </label>
            <select id="client-filter" value={client} onChange={(e) => setClient(e.target.value)} className={fieldSq}>
              <option value="">All clients</option>
              {data.clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="basis-full sm:basis-52">
            <label htmlFor="order-search" className="sr-only">
              Search orders
            </label>
            <input
              id="order-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search orders"
              className={fieldSq}
            />
          </div>
        </div>
      </AccessHead>

      {shot ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:p-10" onMouseDown={(e) => e.target === e.currentTarget && setShot(null)}>
          <div role="dialog" aria-modal="true" aria-label={`Screenshot for ${shot.title}`} className="w-full max-w-5xl overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex items-center justify-between gap-3 border-b border-line bg-raised px-5 py-3">
              <div className="font-mono text-[13px] text-muted">
                screenshot · {shot.title} · {new Date(shot.taken_at).toLocaleString()}
                {shot.note ? ` · ${shot.note}` : ''}
              </div>
              <button type="button" className="min-h-[44px] bg-transparent px-2 font-mono text-[13px] text-muted hover:text-fg" onClick={() => setShot(null)}>
                close
              </button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`data:image/jpeg;base64,${shot.image}`} alt={`What the worker saw on ${shot.title}`} className="block w-full" />
            {shot.photo ? (
              <>
                <p className="m-0 border-t border-line px-4 py-2.5 font-mono text-[12px] text-muted">
                  delivery photo{shot.photo_at ? ` · ${new Date(shot.photo_at).toLocaleString()}` : ''}
                </p>
                <img src={`data:image/jpeg;base64,${shot.photo}`} alt={`Amazon's delivery photo for ${shot.title}`} className="mx-auto block max-h-[80vh] max-w-full" />
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      <ErrorNote message={error} />

      <div role="tablist" aria-label="Order status" className="-mx-3 mb-4 flex gap-1 overflow-x-auto border-b border-line px-3 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
        {TABS.map((t) => {
          const selected = tab === t.id;
          const count = searched.filter((o) => inTab(o, t.id)).length;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(t.id)}
              className="-mb-px inline-flex min-h-[44px] shrink-0 items-center gap-2 border-b-2 bg-transparent px-3 text-sm font-medium sm:px-3.5"
              style={{ borderBottomColor: selected ? 'rgb(var(--accent))' : 'transparent', color: selected ? 'rgb(var(--strong))' : 'rgb(var(--muted))' }}
            >
              <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: t.dot }} />
              {t.label}
              <span className="rounded-full bg-chip px-[7px] py-0.5 font-mono text-xs text-soft">{count}</span>
            </button>
          );
        })}
      </div>

      {hiddenCount > 0 || showHidden ? (
        <div className="-mt-2 mb-3 flex justify-end">
          <button
            type="button"
            onClick={() => setShowHidden((v) => !v)}
            className="min-h-[36px] rounded-lg border border-edge bg-raised px-3 font-mono text-[12px] text-soft"
          >
            {showHidden ? '← back to the queue' : `show hidden (${hiddenCount})`}
          </button>
        </div>
      ) : null}

      <Card
        title={`GET /orders${[showHidden ? 'hidden=1' : '', tab === 'all' ? '' : `status=${tab}`, clientName ? `client=${clientName}` : ''].filter(Boolean).map((p, i) => (i === 0 ? `?${p}` : `&${p}`)).join('')}`}
        right={<Badge>{rows.length}</Badge>}
      >
        <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
          <table className="w-full border-separate border-spacing-0" style={{ minWidth: '880px' }}>
            <thead>
              <tr>
                <th className={DS_TH}><span className={DS_TH_INNER}>Order</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Account</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Cost</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Item</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Client</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Amazon #</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status Timestamp</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Placed</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Actions</span></th>
              </tr>
            </thead>
            <tbody>
        {shown.map((o) => {
          const look = isUnfunded(o) ? { fg: 'rgb(var(--muted))', bg: 'rgb(var(--line))' } : (LOOK[o.status] ?? LOOK.pending);
          // Actively being placed right now — the STATUS line animates blue with trailing dots.
          // A pending order mid-retry is also actively working, so animate it too (otherwise it looks dead).
          const live = o.status === 'ordering' || o.status === 'funding' || (o.status === 'pending' && /^retrying/i.test(o.run_note ?? ''));
          // In-flight states keep their whole-row tint the entire time (pink while waiting to place,
          // yellow while being placed); settled states just flash briefly when freshly updated.
          const active = o.status === 'pending' || o.status === 'funding' || o.status === 'ordering';
          const isOpen = open === o.id;
          const fresh = now !== null && now - new Date(o.updated_at).getTime() < 60000;
          // Timestamp of the current status — when it shipped / delivered / was placed, else last change.
          const statusAt =
            o.status === 'delivered' ? (o.delivered_at ?? o.updated_at)
              : o.status === 'shipped' ? (o.shipped_at ?? o.updated_at)
                : o.status === 'ordered' ? (o.placed_at ?? o.updated_at)
                  : o.updated_at;
          const total = o.buy_cost ?? o.checkout?.total ?? null;
          const window_ = o.checkout?.delivery_estimate ? expected(o.checkout.delivery_estimate) : '';
          const shipping = [o.carrier, o.tracking_number].filter(Boolean).join(' ');
          const note =
            o.status === 'ordered'
              ? window_ ? `Expected ${window_}` : ''
              : o.status === 'shipped'
                ? window_ ? (/\bby\b/i.test(window_) ? `Expected ${window_}` : `Expected by ${window_}`) : shipping ? `Shipped · ${shipping}` : 'Shipped'
                : o.status === 'delivered'
                  ? `Delivered ${/^delivered/i.test(o.checkout?.delivery_estimate ?? '') ? (o.checkout?.delivery_estimate ?? '').replace(/^delivered\s*/i, '') : o.delivered_at ? new Date(o.delivered_at).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''}`.trim()
                  : o.status === 'issue'
                    ? showReason(o.issue_reason)
                    : o.status === 'ordering' || o.status === 'held'
                      ? (o.run_note ?? '')
                      : o.status === 'pending'
                        ? (isWaiting(o)
                            ? 'Waiting for an account to open up — it will order automatically'
                            : o.auto_order_at && now && new Date(o.auto_order_at).getTime() > now
                              ? `Auto-order in ${Math.max(1, Math.ceil((new Date(o.auto_order_at).getTime() - now) / 1000))}s`
                              : o.auto_order_at ? 'Auto-order · waiting for an account' : '')
                        : '';
          return (
            <Fragment key={o.id}>
              <tr
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? '' : o.id)}
                className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised"
                style={active || fresh ? { background: look.bg } : undefined}
              >
                <td className={`${DS_TD} whitespace-nowrap font-mono text-accent`}>{o.dd_number}</td>
                <td className={`${DS_TD} font-mono text-muted`}>{o.account_label ?? '—'}</td>
                <td className={DS_TD}>
                  <span
                    className={`${CHIP} ${statusChipClasses(
                      isUnfunded(o) || closedLabel(o)
                        ? 'muted'
                        : isWaiting(o)
                          ? 'pink'
                          : needsHelp(o) || o.return_state === 'in_progress'
                            ? 'warn'
                            : o.return_state === 'completed'
                              ? 'good'
                              : o.needs_attention
                                ? 'bad'
                                : STATUS_TONE[o.status] ?? 'muted',
                    )}`}
                    title={[isUnfunded(o) ? 'Client needs to fund their account — nothing will order until they do' : isWaiting(o) ? 'Waiting for an account to open up — it will order automatically when one frees, a cooldown ends, or the day resets' : o.needs_attention && !needsHelp(o) ? o.attention_reason ?? 'Needs attention' : o.return_state === 'in_progress' ? 'Return in progress — DiceDrop is watching Amazon' : o.return_state === 'completed' ? 'Return received / refunded' : note].filter(Boolean).join('')}
                  >
                    {closedLabel(o) ? closedLabel(o) : isOrderedNotFound(o) ? 'ordered · not found on account' : isUnfunded(o) ? (o.issue_reason ?? '').toLowerCase() : isWaiting(o) ? 'waiting for account' : needsHelp(o) ? 'help' : o.return_state === 'in_progress' ? 'return' : o.return_state === 'completed' ? 'returned' : o.needs_attention ? 'needs attention' : o.status}
                  </span>
                  {/* 0.57.0: bought, but no screenshot after 15 minutes of retries. The order itself is fine; an operator checks it. */}
                  {o.no_screenshot_at ? (
                    <span
                      className={`${CHIP} ${statusChipClasses('bad')} ml-1`}
                      title="Placed on Amazon, but no screenshot after 15 minutes of retrying. The order status is unchanged; open it on Amazon to check."
                    >
                      no screenshot
                    </span>
                  ) : null}
                </td>
                <td className={`${DS_TD} whitespace-nowrap text-right font-mono tabular-nums`}>{money(total)}</td>
                <td className={`${DS_TD} max-w-[280px]`} title={o.title ?? o.asin ?? ''}>
                  <div className="truncate">
                    {o.asin ? (
                      <a
                        href={`https://www.amazon.com/dp/${o.asin}`}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="text-fg hover:text-accent hover:underline"
                      >
                        {shortTitle(o.title ?? o.asin ?? 'Untitled item')}
                      </a>
                    ) : (
                      shortTitle(o.title ?? 'Untitled item')
                    )}
                    {o.quantity > 1 ? ` ×${o.quantity}` : ''}
                    {o.stuck ? <span className="ml-2 text-warn">· stuck</span> : null}
                    {o.cancel_requested ? <span className="ml-2 text-warn">· cancel req</span> : null}
                  </div>
                </td>
                <td className={`${DS_TD} font-mono text-soft`}>{o.client_name ?? '—'}</td>
                <td className={`${DS_TD} font-mono text-[11px] text-muted`}>{o.amazon_order_id ?? '—'}</td>
                <td className={`${DS_TD} whitespace-nowrap font-mono text-[11px] text-muted`}>
                  {now && statusAt
                    ? `${new Date(statusAt).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })} ${new Date(statusAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
                    : '—'}
                </td>
                <td className={`${DS_TD} whitespace-nowrap font-mono text-muted`}>
                  {now
                    ? `${new Date(o.placed_at ?? o.created_at ?? o.updated_at).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })} ${new Date(o.placed_at ?? o.created_at ?? o.updated_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
                    : ' '}
                </td>
                <td className={`${DS_TD} whitespace-nowrap`} onClick={(e) => e.stopPropagation()}>
                  {(['retry', 'hold', 'cancel'] as Action[])
                    .filter((a) => allowed(o, a))
                    .map((a) => (
                      <button
                        key={a}
                        type="button"
                        disabled={busy === o.id}
                        onClick={() => {
                          if (a === 'cancel' && o.amazon_order_id && confirmCancel !== o.id) {
                            setConfirmCancel(o.id);
                            setTimeout(() => setConfirmCancel((c) => (c === o.id ? '' : c)), 6000);
                            return;
                          }
                          setConfirmCancel('');
                          void act(o, a);
                        }}
                        className={`mr-1 border bg-raised px-2 py-1 font-mono text-[11px] disabled:cursor-not-allowed disabled:opacity-40 ${a === 'cancel' ? 'border-dangerline text-bad' : 'border-edge text-soft hover:text-fg'}`}
                      >
                        {a === 'cancel' && confirmCancel === o.id ? 'confirm' : a}
                      </button>
                    ))}
                  <button
                    type="button"
                    onClick={() => setOpen(isOpen ? '' : o.id)}
                    aria-label={isOpen ? 'Collapse' : 'Expand'}
                    className="border border-edge bg-raised px-2 py-1 font-mono text-[11px] text-muted hover:text-fg"
                  >
                    {isOpen ? '▴' : '▾ open'}
                  </button>
                </td>
              </tr>

              {isOpen ? (
                <tr>
                  <td colSpan={10} className="border-b border-line bg-panel/50 p-0">
                    <div className="px-3 pb-4 pt-3 sm:px-5">
                  {o.issue_reason || o.run_note ? (
                    <div className="mb-3 border border-line">
                      <div className="border-b border-edge bg-panel px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase tracking-wide text-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
                        Status
                      </div>
                      <div className="whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[13px]" style={{ color: live ? 'rgb(var(--accent))' : o.status === 'issue' && !isUnfunded(o) ? '#ef4444' : undefined }}>
                        {live ? <span className="dd-working">{o.run_note || o.issue_reason || 'working'}</span> : showReason(isOrderedNotFound(o) ? o.run_note || o.issue_reason : o.issue_reason || o.run_note)}
                      </div>
                    </div>
                  ) : null}
                  {(() => {
                    const amazonUrl = o.asin ? `https://www.amazon.com/dp/${o.asin}` : null;
                    const groups: { head: string; rows: [string, ReactNode][] }[] = [
                      {
                        head: 'Order',
                        rows: [
                          ['order', o.order_number],
                          ['client', o.client_name],
                          ['store', o.store_code ?? '—'],
                          ['asin', amazonUrl ? <a href={amazonUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">{o.asin}</a> : (o.asin ?? '—')],
                          ['amazon order', o.amazon_order_id ?? 'pending'],
                          ['account', o.account_label ?? 'unassigned'],
                          ['box', o.box_name ?? '—'],
                        ],
                      },
                      {
                        head: 'Money',
                        rows: [
                          ['sale price', money(o.sale_price)],
                          ['fees', money(o.sale_fees)],
                          ['cost', o.buy_cost !== null ? money(o.buy_cost) : o.est_cost !== null ? `est. ${money(o.est_cost)}` : '—'],
                          ['checkout items', o.checkout?.items != null ? money(o.checkout.items) : '—'],
                          ['checkout shipping', o.checkout?.shipping != null ? money(o.checkout.shipping) : '—'],
                          ['checkout tax', o.checkout?.tax != null ? money(o.checkout.tax) : '—'],
                          ['checkout total', o.checkout?.total != null ? money(o.checkout.total) : '—'],
                          ['gift', o.checkout?.gift ?? '—'],
                        ],
                      },
                      {
                        head: 'Shipping',
                        rows: [
                          ['ship to', [o.ship_name, o.ship_line1, o.ship_city, o.ship_state, o.ship_postal].filter(Boolean).join(', ') || '—'],
                          ['tracking', o.tracking_number ?? '—'],
                          ['carrier', o.carrier ?? '—'],
                          ['expected', o.checkout?.delivery_estimate ? expected(o.checkout.delivery_estimate) : '—'],
                        ],
                      },
                    ];
                    return (
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {groups.map((g) => (
                          <div key={g.head} className="border border-line">
                            <div className="border-b border-edge bg-panel px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase tracking-wide text-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
                              {g.head}
                            </div>
                            <div>
                              {g.rows.map(([k, v]) => (
                                <div key={k} className="flex items-start justify-between gap-3 border-b border-divider px-2.5 py-1.5 last:border-b-0">
                                  <span className="shrink-0 font-mono text-[11px] text-muted">{k}</span>
                                  <span className="break-all text-right font-mono text-[12px] text-fg">{v}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                  {Array.isArray(o.session_trail) && o.session_trail.length ? (
                    <div className="mt-3 border border-line">
                      <div className="border-b border-edge bg-panel px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase tracking-wide text-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
                        Last session{o.session_trail_at && now ? ` · ${timeAgo(o.session_trail_at, now)}` : ''}
                      </div>
                      <ol className="space-y-0.5 px-2.5 py-2 font-mono text-[12px] text-soft">
                        {o.session_trail.map((s, i) => (
                          <li key={i} className="flex gap-2">
                            <span className="shrink-0 text-muted">
                              {s.at ? new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}
                            </span>
                            <span className="break-all">{s.text}</span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                  {isInvalidAddress(o) ? (
                    <div className="mt-4 border border-edge bg-raised px-3 py-2 font-mono text-[12px] text-soft">
                      Closed: Amazon would not accept the shipping address. The client was told right away (&quot;Invalid address — update the address and resend&quot;). This order is finished and cannot be re-ordered from here; the client sends a new order with the corrected address.
                    </div>
                  ) : null}
                  {isAmazonCancelled(o) ? (
                    <div className="mt-4 border border-edge bg-raised px-3 py-2 font-mono text-[12px] text-soft">
                      Amazon cancelled this order. The client&apos;s credit and wallet were refunded automatically. Only the client can re-send it — there is no re-order from our end.
                    </div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {o.snapshot_at ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        className={DS_ACT}
                        onClick={async () => {
                          const { data: result } = await supabase.rpc('dd_ops_order_snapshot', { p_order: o.id });
                          const r = result as { taken_at: string; note: string | null; image: string } | null;
                          if (r) setShot({ title: `${o.dd_number} · ${o.order_number}`, ...r });
                          else setError('That screenshot could not be loaded. Try again.');
                        }}
                      >
                        View screenshot
                      </button>
                    ) : null}
                    {o.amazon_order_id && ['ordered', 'shipped', 'issue'].includes(o.status) ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        className={DS_ACT}
                        title="Look at this order on Amazon now, take a new screenshot, and update it"
                        onClick={async () => {
                          setBusy(o.id);
                          setError('');
                          try {
                            const { error: rpcError } = await supabase.rpc('dd_ops_recheck_order', { p_order: o.id });
                            if (rpcError) setError(rpcError.message);
                            else void watchRecheck(o.id);
                            await refresh();
                          } catch {
                            setError('That did not go through. Try again.');
                          } finally {
                            setBusy('');
                          }
                        }}
                      >
                        recheck
                      </button>
                    ) : null}
                    {o.amazon_order_id && ['ordered', 'shipped', 'delivered'].includes(o.status) ? (
                      <button
                        type="button"
                        disabled={Boolean(shotRetry[o.id] && !shotRetry[o.id].done)}
                        className={DS_ACT}
                        title="Open this order on Amazon now and try to take its screenshot. Tells you why if it cannot."
                        onClick={() => void retryShot(o)}
                      >
                        retry screenshot
                      </button>
                    ) : null}
                    {shotRetry[o.id] ? (
                      <span
                        className="basis-full font-mono text-[12px]"
                        style={{ color: !shotRetry[o.id].done ? '#f59e0b' : shotRetry[o.id].ok ? 'var(--st-ordered-fg, #4ade80)' : '#ef4444' }}
                      >
                        screenshot: {shotRetry[o.id].step}
                      </span>
                    ) : null}
                    {recheck[o.id] ? (
                      <span className="basis-full font-mono text-[12px]" style={{ color: recheck[o.id].done ? 'var(--st-ordered-fg, #4ade80)' : '#f59e0b' }}>
                        recheck: {recheck[o.id].step}
                      </span>
                    ) : null}
                    {o.status === 'issue' && !isUnfunded(o) && !isAmazonCancelled(o) && !isInvalidAddress(o) && !o.amazon_order_id ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        title="You fixed what was in the way (ticked the I am human box, answered Amazon, fixed the account). This puts the order straight back in line to be placed."
                        onClick={() => void act(o, 'retry')}
                        className="border border-accent bg-accent px-3 py-1.5 font-mono text-[12px] text-onaccent hover:opacity-90 disabled:opacity-40"
                      >
                        fixed · continue
                      </button>
                    ) : null}
                    {(['retry', 'hold', 'cancel'] as Action[]).map((a) => (
                      <button
                        key={a}
                        type="button"
                        disabled={!allowed(o, a) || busy === o.id}
                        onClick={() => {
                          // An order that is already bought needs a second click: cancelling here does not cancel it on Amazon.
                          if (a === 'cancel' && o.amazon_order_id && confirmCancel !== o.id) {
                            setConfirmCancel(o.id);
                            setTimeout(() => setConfirmCancel((c) => (c === o.id ? '' : c)), 6000);
                            return;
                          }
                          setConfirmCancel('');
                          void act(o, a);
                        }}
                        className={`border bg-raised px-3 py-1.5 font-mono text-[12px] disabled:cursor-not-allowed disabled:opacity-40 ${
                          a === 'cancel' ? 'border-dangerline text-bad' : 'border-edge text-soft hover:text-fg'
                        }`}
                      >
                        {a === 'cancel' && confirmCancel === o.id ? 'already bought · click again to cancel' : a}
                      </button>
                    ))}
                    {o.status === 'cancelled' && !isAmazonCancelled(o) && !isInvalidAddress(o) ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        title="Create a brand-new order from this one and send it. The cancelled order stays dead."
                        onClick={async () => {
                          setBusy(o.id);
                          setError('');
                          try {
                            const { data: res, error: rpcError } = await supabase.rpc('dd_ops_reorder', { p_order: o.id });
                            if (rpcError) setError(rpcError.message);
                            else {
                              const r = res as { dd_number?: string } | null;
                              if (r?.dd_number) setError('');
                            }
                            await refresh();
                          } catch {
                            setError('That did not go through. Try again.');
                          } finally {
                            setBusy('');
                          }
                        }}
                        className="border border-accent bg-raised px-3 py-1.5 font-mono text-[12px] text-accent hover:bg-accent hover:text-onaccent disabled:opacity-40"
                      >
                        resend as new order
                      </button>
                    ) : null}
                    {!wasPlaced(o) && !isAmazonCancelled(o) && !isInvalidAddress(o) && ((o.status === 'issue' && !isUnfunded(o)) || o.status === 'held' || o.status === 'cancelled' || isWaiting(o)) ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        title="Re-route this order to a different available account now — the current account is skipped and the dispatcher auto-picks another one with an open slot."
                        onClick={async () => {
                          setBusy(o.id);
                          setError('');
                          try {
                            const { error: rpcError } = await supabase.rpc('dd_ops_retry_new_box', { p_order: o.id });
                            if (rpcError) setError(rpcError.message);
                            await refresh();
                          } catch {
                            setError('That did not go through. Try again.');
                          } finally {
                            setBusy('');
                          }
                        }}
                        className="border border-accent bg-raised px-3 py-1.5 font-mono text-[12px] text-accent hover:bg-accent hover:text-onaccent disabled:opacity-40"
                      >
                        send to new account
                      </button>
                    ) : null}
                    {!o.return_state ? (
                      <button
                        type="button"
                        disabled={busy === o.id || !o.amazon_order_id}
                        title="Mark this order as having a return in progress. DiceDrop will watch Amazon and complete it when the return is received, and tell DiceOps."
                        onClick={() => void returnAct(o, 'open')}
                        className={DS_ACT}
                      >
                        return
                      </button>
                    ) : o.return_state === 'in_progress' ? (
                      <>
                        <button
                          type="button"
                          disabled={busy === o.id}
                          title="Mark the return as received/refunded now (normally DiceDrop does this automatically)."
                          onClick={() => void returnAct(o, 'complete')}
                          className={DS_ACT}
                        >
                          return done
                        </button>
                        <button
                          type="button"
                          disabled={busy === o.id}
                          title="Cancel the return tracking (clears the return flag)."
                          onClick={() => void returnAct(o, 'clear')}
                          className={DS_ACT}
                        >
                          ✕
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy === o.id}
                      title={o.hidden_at ? 'Put this order back in the main queue' : 'Hide this order from the main queue (it is not deleted)'}
                      onClick={async () => {
                        setBusy(o.id);
                        setError('');
                        try {
                          const { error: rpcError } = await supabase.rpc('dd_ops_hide_order', { p_order: o.id, p_hide: !o.hidden_at });
                          if (rpcError) setError(rpcError.message);
                          await refresh();
                        } catch {
                          setError('That did not go through. Try again.');
                        } finally {
                          setBusy('');
                        }
                      }}
                      className={DS_ACT}
                    >
                      {o.hidden_at ? 'unhide' : 'hide'}
                    </button>
                  </div>
                    </div>
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-5 py-12 text-center font-mono text-[13px] text-muted">
                    {data.orders.length === 0 ? 'no orders yet. they appear here the moment a client sends one.' : 'no orders match.'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {pager}
      </Card>
    </>
  );
}
