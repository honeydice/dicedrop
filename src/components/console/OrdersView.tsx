'use client';

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { money, timeAgo } from '@/lib/format';
import type { OpsOrder, OpsOrders, OrderStatus } from '@/lib/types';
import { Badge, btn, btnAccent, Card, ErrorNote, field, label, PageHead, Tile } from './ui';
import { usePaged } from './Pager';
import { useLive, useNow } from './useLive';

const LOOK: Record<OrderStatus, { fg: string; bg: string }> = {
  pending: { fg: 'var(--st-pending-fg)', bg: 'var(--st-pending-bg)' },
  ordering: { fg: 'var(--st-ordering-fg)', bg: 'var(--st-ordering-bg)' },
  ordered: { fg: 'var(--st-ordered-fg)', bg: 'var(--st-ordered-bg)' },
  shipped: { fg: 'var(--st-shipped-fg)', bg: 'var(--st-shipped-bg)' },
  delivered: { fg: 'var(--st-delivered-fg)', bg: 'var(--st-delivered-bg)' },
  issue: { fg: 'var(--st-issue-fg)', bg: 'var(--st-issue-bg)' },
  held: { fg: 'var(--st-held-fg)', bg: 'var(--st-held-bg)' },
  cancelled: { fg: 'var(--st-cancelled-fg)', bg: 'var(--st-cancelled-bg)' },
};

type TabId = 'all' | 'pending' | 'ordering' | 'ordered' | 'shipped' | 'delivered' | 'issue';

/** Solid status colors for the row label: pink pending, yellow ordering, blue ordered, green delivered. */
const PILL: Record<string, { bg: string; fg: string }> = {
  pending: { bg: '#f9a8d4', fg: '#500724' },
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
  { id: 'ordering', label: 'Ordering', dot: PILL.ordering.bg },
  { id: 'ordered', label: 'Ordered', dot: PILL.ordered.bg },
  { id: 'shipped', label: 'Shipped', dot: PILL.shipped.bg },
  { id: 'delivered', label: 'Delivered', dot: PILL.delivered.bg },
  { id: 'issue', label: 'Issues', dot: PILL.issue.bg },
];

// Datasheet grid — Access-style blocky table: raised sticky headers, hard gridlines.
const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 py-2 border-b border-line border-r border-divider text-[12px] align-middle';

/** Amazon's "I am human" box: nothing is wrong with the order, a person just has to tick it. Shown as HELP, and clients are not told. */
function needsHelp(o: OpsOrder): boolean {
  return o.status === 'issue' && o.issue_reason === 'Human check';
}

type Action = 'retry' | 'hold' | 'cancel';

function allowed(o: OpsOrder, action: Action): boolean {
  if (action === 'retry') return o.status === 'issue' || o.status === 'held' || o.status === 'cancelled' || o.stuck;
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
  const [testOpen, setTestOpen] = useState(false);
  const [checked, setChecked] = useState('');
  const [test, setTest] = useState({ item: '', quantity: '1', ship_name: '', ship_line1: '', ship_line2: '', ship_city: '', ship_state: '', ship_postal: '', ship_phone: '', gift: 'true', gift_from: '', gift_message: '' });
  const [shot, setShot] = useState<{ title: string; taken_at: string; note: string | null; image: string } | null>(null);

  const rpc = async (id: string, fn: string, args: Record<string, unknown>): Promise<unknown | null> => {
    setBusy(id);
    setError('');
    try {
      const { data: result, error: rpcError } = await supabase.rpc(fn, args);
      if (rpcError) {
        setError(rpcError.message);
        return null;
      }
      await refresh();
      return result ?? true;
    } catch {
      setError('That did not go through. Try again.');
      return null;
    } finally {
      setBusy('');
    }
  };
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
  const rows = useMemo(() => searched.filter((o) => tab === 'all' || o.status === tab), [searched, tab]);
  const { shown, pager } = usePaged(rows, tab);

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
      <PageHead title="Orders" hint={`${rows.length} shown of ${data.total_orders}${data.total_orders > data.orders.length ? ` (latest ${data.orders.length} loaded)` : ''}`}>
        <div className="flex w-full max-w-[640px] flex-1 flex-wrap items-center gap-2 sm:gap-3">
          <span className="inline-flex items-center gap-2 text-[13px] font-medium" style={{ color: live ? 'rgb(var(--good))' : 'rgb(var(--muted))' }}>
            <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: live ? 'rgb(var(--good))' : 'rgb(var(--muted))' }} />
            {live ? 'Live' : 'Connecting'}
          </span>
          <div className="flex-1 basis-32 sm:flex-none sm:basis-44">
            <label htmlFor="client-filter" className="sr-only">
              Client
            </label>
            <select id="client-filter" value={client} onChange={(e) => setClient(e.target.value)} className={field}>
              <option value="">All clients</option>
              {data.clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="basis-full sm:flex-1 sm:basis-56">
            <label htmlFor="order-search" className="sr-only">
              Search orders
            </label>
            <input
              id="order-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search orders"
              className={field}
            />
          </div>
        </div>
      </PageHead>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button type="button" className={btn} onClick={() => setTestOpen(!testOpen)}>
          {testOpen ? 'Close test order' : 'New test order'}
        </button>
        <button
          type="button"
          disabled={busy === 'check'}
          className={btn}
          onClick={async () => {
            const n = await rpc('check', 'dd_ops_check_orders_now', {});
            if (n !== null) setChecked(typeof n === 'number' && n > 0 ? `checking ${n} account${n === 1 ? '' : 's'} on Amazon now` : 'no placed orders are waiting on Amazon');
          }}
        >
          Check Amazon now
        </button>
        {checked ? <span className="basis-full font-mono text-xs text-muted sm:basis-auto">{checked}</span> : null}
      </div>

      {testOpen ? (
        <div className="mb-5">
          <Card title="POST /orders (test)">
            <form
              className="grid gap-3 px-5 py-4 sm:grid-cols-6"
              autoComplete="off"
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await rpc('new', 'dd_ops_create_test_order', { p: { ...test, gift: test.gift_message.trim() ? 'true' : 'false' } });
                if (ok) {
                  setTest({ item: '', quantity: '1', ship_name: '', ship_line1: '', ship_line2: '', ship_city: '', ship_state: '', ship_postal: '', ship_phone: '', gift: 'true', gift_from: '', gift_message: '' });
                  setTestOpen(false);
                  setTab('all');
                }
              }}
            >
              {(
                [
                  ['item', 'Amazon link or ASIN', 'sm:col-span-5', 'https://www.amazon.com/dp/B0XXXXXXXX'],
                  ['quantity', 'Qty', 'sm:col-span-1', '1'],
                  ['ship_name', 'Buyer full name', 'sm:col-span-3', ''],
                  ['ship_phone', 'Phone (optional)', 'sm:col-span-3', ''],
                  ['ship_line1', 'Address line 1', 'sm:col-span-4', ''],
                  ['ship_line2', 'Apt / unit (optional)', 'sm:col-span-2', ''],
                  ['ship_city', 'City', 'sm:col-span-3', ''],
                  ['ship_state', 'State (2 letters)', 'sm:col-span-1', 'TX'],
                  ['ship_postal', 'Zip', 'sm:col-span-2', ''],
                  ['gift_from', 'Gift from (blank = not a gift)', 'sm:col-span-2', 'DiceDrop'],
                  ['gift_message', 'Gift message', 'sm:col-span-4', ''],
                ] as const
              ).map(([key, text, span, hint]) => (
                <div key={key} className={span}>
                  <label htmlFor={`t-${key}`} className={label}>
                    {text}
                  </label>
                  <input
                    id={`t-${key}`}
                    value={test[key]}
                    placeholder={hint}
                    maxLength={key === 'ship_state' ? 2 : key === 'item' ? 400 : key === 'gift_message' ? 240 : 80}
                    onChange={(e) => setTest({ ...test, [key]: e.target.value })}
                    className={`${field} ${key === 'item' ? 'font-mono' : ''}`}
                  />
                </div>
              ))}
              <div className="flex items-center gap-3 sm:col-span-6">
                <button type="submit" disabled={busy === 'new'} className={btnAccent}>
                  Add to queue
                </button>
                <span className="font-mono text-xs text-muted">added as held · orders are placed when a client sends them with auto-order</span>
              </div>
            </form>
          </Card>
        </div>
      ) : null}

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
          </div>
        </div>
      ) : null}

      <section aria-label="Spend" className="mb-5 flex flex-wrap gap-3">
        <Tile label="Spent today" value={money(Number(data.spent_today))} />
        <Tile
          label="Pending estimate"
          value={money(pendingTotal)}
          tone="accent"
          hint={data.pending_missing_cost > 0 ? `${data.pending_missing_cost} waiting on a price to estimate` : undefined}
        />
        <Tile label="Projected today" value={money(Number(data.spent_today) + pendingTotal)} />
      </section>

      <ErrorNote message={error} />

      <div role="tablist" aria-label="Order status" className="-mx-3 mb-4 flex gap-1 overflow-x-auto border-b border-line px-3 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
        {TABS.map((t) => {
          const selected = tab === t.id;
          const count = searched.filter((o) => t.id === 'all' || o.status === t.id).length;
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
                <th className={DS_TH}><span className={DS_TH_INNER}>Store</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Item</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Account</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Amazon #</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Cost</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Placed</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Actions</span></th>
              </tr>
            </thead>
            <tbody>
        {shown.map((o) => {
          const look = LOOK[o.status] ?? LOOK.pending;
          const pill = PILL[o.status] ?? PILL.pending;
          const isOpen = open === o.id;
          const fresh = now !== null && now - new Date(o.updated_at).getTime() < 60000;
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
                    ? (o.issue_reason ?? '')
                    : o.status === 'ordering' || o.status === 'held'
                      ? (o.run_note ?? '')
                      : o.status === 'pending' && o.auto_order_at
                        ? (now && new Date(o.auto_order_at).getTime() > now ? `Auto-order in ${Math.max(1, Math.ceil((new Date(o.auto_order_at).getTime() - now) / 1000))}s` : 'Auto-order · waiting for an account')
                        : '';
          return (
            <Fragment key={o.id}>
              <tr
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? '' : o.id)}
                className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised"
                style={fresh ? { background: look.bg } : undefined}
              >
                <td className={`${DS_TD} whitespace-nowrap font-mono text-accent`}>{o.dd_number}</td>
                <td className={`${DS_TD} font-mono text-soft`}>{o.store_code ?? '—'}</td>
                <td className={`${DS_TD} max-w-[280px] truncate`} title={o.title ?? o.asin ?? ''}>
                  {shortTitle(o.title ?? o.asin ?? 'Untitled item')}
                  {o.quantity > 1 ? ` ×${o.quantity}` : ''}
                  {o.stuck ? <span className="ml-2 text-warn">· stuck</span> : null}
                  {o.cancel_requested ? <span className="ml-2 text-warn">· cancel req</span> : null}
                </td>
                <td className={`${DS_TD} font-mono text-muted`}>{o.account_label ?? '—'}</td>
                <td className={DS_TD}>
                  <span
                    className="inline-block px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wide"
                    title={[o.return_state === 'in_progress' ? 'Return in progress — DiceDrop is watching Amazon' : o.return_state === 'completed' ? 'Return received / refunded' : note].filter(Boolean).join('')}
                    style={
                      needsHelp(o)
                        ? { background: '#f59e0b', color: '#1c1917' }
                        : o.return_state === 'in_progress'
                          ? { background: '#f59e0b', color: '#1c1917' }
                          : o.return_state === 'completed'
                            ? { background: 'rgba(74,222,128,0.18)', color: '#4ade80' }
                            : { background: pill.bg, color: pill.fg }
                    }
                  >
                    {needsHelp(o) ? 'help' : o.return_state === 'in_progress' ? 'return' : o.return_state === 'completed' ? 'returned' : o.status}
                  </span>
                </td>
                <td className={`${DS_TD} font-mono text-[11px] text-muted`}>{o.amazon_order_id ?? '—'}</td>
                <td className={`${DS_TD} whitespace-nowrap text-right font-mono tabular-nums`}>{money(total)}</td>
                <td className={`${DS_TD} whitespace-nowrap font-mono text-muted`}>
                  {now ? new Date(o.placed_at ?? o.created_at ?? o.updated_at).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }) : ' '}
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
                  <td colSpan={9} className="border-b border-line bg-panel/50 p-0">
                    <div className="px-3 pb-4 pt-3 sm:px-5">
                  {o.issue_reason || o.run_note ? (
                    <div className="mb-3 rounded-lg border border-line bg-raised p-3">
                      <div className="mb-1 font-mono text-xs text-muted">status</div>
                      <div className="whitespace-pre-wrap break-words font-mono text-[13px]" style={{ color: o.status === 'issue' ? '#ef4444' : undefined }}>
                        {o.issue_reason || o.run_note}
                      </div>
                    </div>
                  ) : null}
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 font-mono text-xs sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))] sm:gap-x-6">
                    {[
                      ['order', o.order_number],
                      ['client', o.client_name],
                      ['amazon_order', o.amazon_order_id ?? 'pending'],
                      ['account', o.account_label ?? 'unassigned'],
                      ['box', o.box_name ?? '—'],
                      ['store', o.store_code ?? '—'],
                      ['asin', o.asin ?? '—'],
                      ['price', money(o.sale_price)],
                      ['fees', money(o.sale_fees)],
                      ['cost', o.buy_cost !== null ? money(o.buy_cost) : o.est_cost !== null ? `est. ${money(o.est_cost)}` : '—'],
                      ['tracking', o.tracking_number ?? '—'],
                      ['carrier', o.carrier ?? '—'],
                      ['ship_to', [o.ship_name, o.ship_line1, o.ship_city, o.ship_state, o.ship_postal].filter(Boolean).join(', ') || '—'],
                      ['checkout_items', o.checkout?.items != null ? money(o.checkout.items) : '—'],
                      ['checkout_shipping', o.checkout?.shipping != null ? money(o.checkout.shipping) : '—'],
                      ['checkout_tax', o.checkout?.tax != null ? money(o.checkout.tax) : '—'],
                      ['checkout_total', o.checkout?.total != null ? money(o.checkout.total) : '—'],
                      ['gift', o.checkout?.gift ?? '—'],
                      ['expected', o.checkout?.delivery_estimate ? expected(o.checkout.delivery_estimate) : '—'],
                    ].map(([k, v]) => (
                      <div key={k}>
                        <dt className="text-muted">{k}</dt>
                        <dd className="mt-0.5 break-all text-fg">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {Array.isArray(o.session_trail) && o.session_trail.length ? (
                    <div className="mt-4">
                      <div className="font-mono text-xs text-muted">
                        last session{o.session_trail_at && now ? ` · ${timeAgo(o.session_trail_at, now)}` : ''}
                      </div>
                      <ol className="mt-1 space-y-0.5 font-mono text-[12px] text-soft">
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
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {o.snapshot_at ? (
                      <button
                        type="button"
                        disabled={busy === o.id}
                        className={btn}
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
                        className={btn}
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
                    {recheck[o.id] ? (
                      <span className="basis-full font-mono text-[12px]" style={{ color: recheck[o.id].done ? 'var(--st-ordered-fg, #4ade80)' : '#f59e0b' }}>
                        recheck: {recheck[o.id].step}
                      </span>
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
                        className={`min-h-[44px] rounded-lg border bg-raised px-4 font-mono text-[13px] disabled:cursor-not-allowed disabled:opacity-40 ${
                          a === 'cancel' ? 'border-dangerline text-bad' : 'border-edge text-fg'
                        }`}
                      >
                        {a === 'cancel' && confirmCancel === o.id ? 'already bought · click again to cancel' : a}
                      </button>
                    ))}
                    {!o.return_state ? (
                      <button
                        type="button"
                        disabled={busy === o.id || !o.amazon_order_id}
                        title="Mark this order as having a return in progress. DiceDrop will watch Amazon and complete it when the return is received, and tell DiceOps."
                        onClick={() => void returnAct(o, 'open')}
                        className="min-h-[44px] rounded-lg border border-edge bg-raised px-4 font-mono text-[13px] text-fg disabled:cursor-not-allowed disabled:opacity-40"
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
                          className="min-h-[44px] rounded-lg border border-edge bg-raised px-4 font-mono text-[13px] text-fg disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          return done
                        </button>
                        <button
                          type="button"
                          disabled={busy === o.id}
                          title="Cancel the return tracking (clears the return flag)."
                          onClick={() => void returnAct(o, 'clear')}
                          className="min-h-[44px] rounded-lg border border-edge bg-raised px-4 font-mono text-[13px] text-muted disabled:cursor-not-allowed disabled:opacity-40"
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
                      className="min-h-[44px] rounded-lg border border-edge bg-raised px-4 font-mono text-[13px] text-soft disabled:cursor-not-allowed disabled:opacity-40"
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
                  <td colSpan={9} className="px-5 py-12 text-center font-mono text-[13px] text-muted">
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
