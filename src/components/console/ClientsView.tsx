'use client';

import { Fragment, useState } from 'react';
import { clientDeposit, getClientPayments, type ClientPayments, createClientRecord, createKey, getPulseLog, getSigningSecret, sellCredits, resendPulse, revokeKey, rotateKey, sendTestPulse, setClientAutoOrder, setClientBalance, setClientCredits, setClientStatus, setKeyWebhook, type PulseLine, type Result } from '@/app/(console)/actions';
import { money, timeAgo } from '@/lib/format';
import type { OpsClient } from '@/lib/types';
import { Badge, btnSq as btn, btnAccentSq as btnAccent, btnDangerSq as btnDanger, Card, CHIP, type ChipTone, Dot, ErrorNote, fieldSq as field, label, PageHead, statusChipClasses, TONE, when } from './ui';
import { useLive, useNow } from './useLive';

interface Reveal {
  clientId: string;
  keyName: string;
  key: string;
  secret: string;
}

const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle whitespace-nowrap';

const CLIENT_TONE: Record<string, ChipTone> = { active: 'good', paused: 'warn', archived: 'muted' };

export function ClientsView({ initial, initialError, baseUrl }: { initial: OpsClient[]; initialError: string; baseUrl: string }) {
  const { data, error, setError, refresh } = useLive<OpsClient[]>('dd_ops_clients', undefined, initial, initialError, 15000);
  const now = useNow();
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [keyFor, setKeyFor] = useState('');
  const [keyName, setKeyName] = useState('');
  const [keyHook, setKeyHook] = useState('');
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [hookFor, setHookFor] = useState('');
  const [hookUrl, setHookUrl] = useState('');
  const [shown, setShown] = useState<{ id: string; secret: string; copied: boolean } | null>(null);
  const [pulses, setPulses] = useState<{ id: string; lines: PulseLine[] | null } | null>(null);
  const [depFor, setDepFor] = useState('');
  const [depAmt, setDepAmt] = useState('');
  const [crBuyFor, setCrBuyFor] = useState('');
  const [crBuyQty, setCrBuyQty] = useState('');
  const [crBuyAmt, setCrBuyAmt] = useState('');

  // Payment history: what the client has paid us, for balance and for credits.
  const [pays, setPays] = useState<{ id: string; data: ClientPayments | null } | null>(null);
  const loadPays = async (clientId: string) => {
    const data = await getClientPayments(clientId);
    if (data) setPays({ id: clientId, data });
    else setError('The payment history could not be loaded. Try again.');
  };

  const loadPulses = async (clientId: string) => {
    const lines = await getPulseLog(clientId);
    if (lines) setPulses({ id: clientId, lines });
    else setError('The pulse log could not be loaded. Try again.');
  };

  const run = async (work: () => Promise<Result>): Promise<Result | null> => {
    setBusy(true);
    setError('');
    try {
      const result = await work();
      if (!result.ok) setError(result.error);
      await refresh();
      return result;
    } catch {
      setError('That did not go through. Try again.');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) =>
    setOpen((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const snippet = `// Send an order to DiceDrop
const res = await fetch('${baseUrl}/api/v1/orders', {
  method: 'POST',
  headers: {
    'Authorization': \`Bearer \${process.env.DICEDROP_API_KEY}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    order_number: '22-15411-33373',
    line_id: '10085630888922',        // optional, for multi-item orders
    store_code: 'CA009',
    title: 'Watercolor Paint Brushes 12Pcs',
    asin: 'B0XXXXXXXX',               // or buy_url
    quantity: 1,
    sale_price: 19.99,
    sale_fees: 3.10,
    est_cost: 11.50,                  // optional, powers the pending estimate
    buyer: { name: 'Jane Buyer', username: 'jane_buyer' },
    ship_to: { name: 'Jane Buyer', line1: '100 Example St', city: 'Austin', state: 'TX', postal_code: '73301', phone: '5125550100' },
  }),
});
const { order } = await res.json();   // order.id, order.status

// Full reference and the copy-paste pulse receiver: ${baseUrl}/docs
// GET  ${baseUrl}/api/v1/orders/{id}        (id or DiceDrop number, e.g. DD-100042)
// POST ${baseUrl}/api/v1/orders/{id}/cancel   (or /hold, /retry)`;

  return (
    <>
      <PageHead title="Clients" hint="Who is sending orders. A client is a name plus its API keys; clients never sign in. Click a row to manage its keys, balance and pulses." />
      <ErrorNote message={error} />

      <form
        className="mb-4 flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const result = await run(() => createClientRecord(newName));
          if (result?.ok) setNewName('');
        }}
      >
        <div className="flex-1 basis-64">
          <label htmlFor="client-name" className={label}>
            New client
          </label>
          <input id="client-name" value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={80} placeholder="DiceOps" className="h-9 w-full border border-edge bg-ink px-2.5 text-[13px] text-fg" />
        </div>
        <button type="submit" disabled={busy || !newName.trim()} className={btnAccent}>
          Add client
        </button>
      </form>

      <Card title="client directory" right={<Badge>{data.length} client{data.length === 1 ? '' : 's'}</Badge>}>
        <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
          <table className="w-full min-w-[920px] border-separate border-spacing-0">
            <thead>
              <tr>
                <th className={DS_TH}><span className={DS_TH_INNER}>Client</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Balance</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Credits</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Pending</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Issues</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Today</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Keys</span></th>
                <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>24h</span></th>
              </tr>
            </thead>
            <tbody>
              {data.length === 0 ? (
                <tr>
                  <td colSpan={9} className="border-b border-line px-4 py-12 text-center font-mono text-[13px] text-muted">
                    no clients yet. add one above, then open it to create its API key.
                  </td>
                </tr>
              ) : (
                data.map((c) => {
                  const isOpen = open.has(c.id);
                  const activeKeys = c.keys.filter((k) => !k.revoked_at).length;
                  const bal = Number(c.current_balance);
                  const avail = Number(c.credits) - Number(c.credits_in_flight);
                  const crColor = avail <= 0 ? TONE.bad : avail < 25 ? TONE.warn : TONE.good;
                  return (
                    <Fragment key={c.id}>
                      <tr className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised" onClick={() => toggle(c.id)}>
                        {/* Client */}
                        <td className={DS_TD}>
                          <span className="flex items-center gap-2">
                            <span aria-hidden="true" className="w-3 shrink-0 font-mono text-[11px] text-muted">{isOpen ? '▾' : '▸'}</span>
                            <Dot color={c.status === 'active' ? TONE.good : TONE.warn} />
                            <span className="shrink-0 font-mono text-[13px] font-medium text-fg">{c.name}</span>
                            <span className="shrink-0 font-mono text-[11px] text-muted">
                              {c.orders_total} orders · last {c.last_order_at && now ? timeAgo(c.last_order_at, now) : 'never'}
                            </span>
                            {c.auto_order ? (
                              <span className="shrink-0 rounded-ctl px-1.5 py-px font-mono text-[10px] font-semibold" style={{ background: 'rgba(52,211,153,0.14)', color: 'rgb(52,211,153)' }} title="Orders from this client are bought automatically after a short delay.">
                                Auto-order
                              </span>
                            ) : null}
                          </span>
                        </td>
                        {/* Status */}
                        <td className={DS_TD}>
                          <span className={`${CHIP} ${statusChipClasses(CLIENT_TONE[c.status] ?? 'muted')}`}>{c.status}</span>
                        </td>
                        {/* Balance */}
                        <td className={`${DS_TD} text-right font-mono text-[12px] font-bold`} style={{ color: bal < 0 ? TONE.bad : bal > 0 ? TONE.good : 'rgb(var(--muted))' }}>
                          {money(bal)}
                        </td>
                        {/* Credits */}
                        <td className={`${DS_TD} text-right font-mono text-[12px] font-bold`} style={{ color: crColor }} title={c.credits_in_flight > 0 ? `${c.credits} on hand · ${c.credits_in_flight} in flight` : undefined}>
                          {Number(c.credits).toLocaleString()}
                        </td>
                        {/* Pending */}
                        <td className={`${DS_TD} text-right font-mono text-[12px] text-fg`}>{c.pending}</td>
                        {/* Issues */}
                        <td className={`${DS_TD} text-right font-mono text-[12px]`} style={{ color: c.issues > 0 ? TONE.bad : 'rgb(var(--muted))' }}>{c.issues}</td>
                        {/* Today */}
                        <td className={`${DS_TD} text-right font-mono text-[12px] text-fg`}>{money(Number(c.spent_today))}</td>
                        {/* Keys */}
                        <td className={`${DS_TD} text-right font-mono text-[12px]`} style={{ color: activeKeys > 0 ? 'rgb(var(--fg))' : 'rgb(var(--muted))' }}>{activeKeys}</td>
                        {/* 24h */}
                        <td className={`${DS_TD} text-right font-mono text-[12px] text-muted`}>{c.orders_24h}</td>
                      </tr>

                      {isOpen ? (
                        <tr>
                          <td colSpan={9} className="border-b border-line bg-raised/30 p-0">
                            <div className="px-3 py-4 sm:px-6 sm:py-5" onClick={(e) => e.stopPropagation()}>
                              {/* Client controls */}
                              <div className="mb-4 flex flex-wrap items-center gap-2">
                                <button type="button" disabled={busy} className={btn} onClick={() => void run(() => setClientStatus(c.id, c.status === 'active' ? 'paused' : 'active'))}>
                                  {c.status === 'active' ? 'Pause client' : 'Resume client'}
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  className={c.auto_order ? btnAccent : btn}
                                  title="When on, this client can send orders that are bought automatically after a short delay."
                                  onClick={() => void run(() => setClientAutoOrder(c.id, !c.auto_order))}
                                >
                                  {c.auto_order ? 'Auto-order on' : 'Auto-order off'}
                                </button>
                                <button type="button" className={btn} onClick={() => { setDepFor(depFor === c.id ? '' : c.id); setDepAmt(''); }}>
                                  Make a payment
                                </button>
                                <button type="button" className={btn} onClick={() => { setCrBuyFor(crBuyFor === c.id ? '' : c.id); setCrBuyQty(''); setCrBuyAmt(''); }}>
                                  Buy credits
                                </button>
                                <button
                                  type="button"
                                  className={btn}
                                  aria-expanded={pulses?.id === c.id}
                                  onClick={() => {
                                    if (pulses?.id === c.id) return setPulses(null);
                                    setPulses({ id: c.id, lines: null });
                                    void loadPulses(c.id);
                                  }}
                                >
                                  {pulses?.id === c.id ? 'Hide pulses' : 'Pulses'}
                                </button>
                                <button
                                  type="button"
                                  className={btn}
                                  aria-expanded={pays?.id === c.id}
                                  onClick={() => {
                                    if (pays?.id === c.id) return setPays(null);
                                    setPays({ id: c.id, data: null });
                                    void loadPays(c.id);
                                  }}
                                >
                                  {pays?.id === c.id ? 'Hide payments' : 'Payment history'}
                                </button>
                              </div>

                              {depFor === c.id ? (
                                <form
                                  className="mb-4 flex flex-wrap items-end gap-3 border border-edge bg-ink px-4 py-3"
                                  onSubmit={async (e) => {
                                    e.preventDefault();
                                    const amt = Number(depAmt);
                                    if (!Number.isFinite(amt) || amt <= 0) return;
                                    const result = await run(() => clientDeposit(c.id, amt, 'Payment'));
                                    if (result?.ok) { setDepFor(''); setDepAmt(''); }
                                  }}
                                >
                                  <div className="flex-1 basis-44">
                                    <label htmlFor={`dep-${c.id}`} className={label}>Payment amount (money paid in)</label>
                                    <input id={`dep-${c.id}`} type="number" min="0" step="0.01" value={depAmt} onChange={(e) => setDepAmt(e.target.value)} placeholder="1000.00" className={field} />
                                  </div>
                                  <button type="submit" disabled={busy || !(Number(depAmt) > 0)} className={btnAccent}>Add payment</button>
                                </form>
                              ) : null}

                              {crBuyFor === c.id ? (
                                <form
                                  className="mb-4 flex flex-wrap items-end gap-3 border border-edge bg-ink px-4 py-3"
                                  onSubmit={async (e) => {
                                    e.preventDefault();
                                    const qty = Math.trunc(Number(crBuyQty));
                                    const amt = Number(crBuyAmt);
                                    if (!Number.isFinite(qty) || qty <= 0) return;
                                    if (!Number.isFinite(amt) || amt < 0) return;
                                    const result = await run(() => sellCredits(c.id, qty, amt, 'Payment for credit'));
                                    if (result?.ok) { setCrBuyFor(''); setCrBuyQty(''); setCrBuyAmt(''); }
                                  }}
                                >
                                  <div className="flex-1 basis-44">
                                    <label htmlFor={`crbuy-${c.id}`} className={label}>Credits purchased (how many to add)</label>
                                    <input id={`crbuy-${c.id}`} type="number" min="0" step="1" value={crBuyQty} onChange={(e) => setCrBuyQty(e.target.value)} placeholder="500" className={field} />
                                  </div>
                                  <div className="flex-1 basis-44">
                                    <label htmlFor={`crbuyamt-${c.id}`} className={label}>Dollar amount paid ($)</label>
                                    <input id={`crbuyamt-${c.id}`} type="number" min="0" step="0.01" value={crBuyAmt} onChange={(e) => setCrBuyAmt(e.target.value)} placeholder="37.00" className={field} />
                                  </div>
                                  <button type="submit" disabled={busy || !(Math.trunc(Number(crBuyQty)) > 0) || !(Number(crBuyAmt) >= 0) || crBuyAmt === ''} className={btnAccent}>Add credits</button>
                                </form>
                              ) : null}

                              {/* Admin override — set balance or credits to any value (operators only) */}
                              <div className="mb-4 border border-edge bg-ink">
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-divider bg-panel/40 px-4 py-2">
                                  <span className="font-mono text-[11px] font-bold uppercase tracking-wide text-soft">Adjust &middot; admin only</span>
                                  <span className="font-mono text-[12px]" style={{ color: crColor }}>
                                    {Number(c.credits).toLocaleString()} credits{c.credits_in_flight > 0 ? ` · ${c.credits_in_flight} in flight · ${avail.toLocaleString()} free` : ''}
                                    {avail <= 0 ? ' · orders blocked' : ''}
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-end gap-4 px-4 py-3">
                                  <form
                                    className="flex items-end gap-2"
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      const v = Number(new FormData(e.currentTarget).get('bal'));
                                      if (!Number.isFinite(v)) return;
                                      void run(() => setClientBalance(c.id, Math.round(v * 100) / 100));
                                    }}
                                  >
                                    <div style={{ width: '9rem' }}>
                                      <label htmlFor={`bal-${c.id}`} className={label}>Balance ($)</label>
                                      <input id={`bal-${c.id}`} name="bal" type="number" step="0.01" defaultValue={bal} key={`bal-${c.id}-${bal}`} className={field} />
                                    </div>
                                    <button type="submit" disabled={busy} className={btnAccent}>Set</button>
                                  </form>
                                  <form
                                    className="flex items-end gap-2"
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      const v = Math.trunc(Number(new FormData(e.currentTarget).get('cr')));
                                      if (!Number.isFinite(v)) return;
                                      void run(() => setClientCredits(c.id, v));
                                    }}
                                  >
                                    <div style={{ width: '9rem' }}>
                                      <label htmlFor={`cr-${c.id}`} className={label}>Credits</label>
                                      <input id={`cr-${c.id}`} name="cr" type="number" step="1" defaultValue={c.credits} key={`cr-${c.id}-${c.credits}`} className={field} />
                                    </div>
                                    <button type="submit" disabled={busy} className={btnAccent}>Set</button>
                                  </form>
                                </div>
                              </div>

                              {/* API keys — kept apart from the client row */}
                              <div className="border border-edge bg-ink">
                                <div className="flex items-center justify-between gap-3 border-b border-divider bg-panel/40 px-4 py-2">
                                  <span className="font-mono text-[11px] font-bold uppercase tracking-wide text-soft">API keys</span>
                                  <button type="button" className={btn} onClick={() => { setKeyFor(keyFor === c.id ? '' : c.id); setKeyName(''); setKeyHook(''); }}>
                                    {keyFor === c.id ? 'Cancel' : 'New API key'}
                                  </button>
                                </div>

                                {keyFor === c.id ? (
                                  <form
                                    className="flex flex-wrap items-end gap-3 border-b border-divider px-4 py-3"
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      const result = await run(() => createKey(c.id, keyName, keyHook));
                                      if (result?.ok && result.secret) {
                                        setReveal({ clientId: c.id, keyName, key: result.secret, secret: result.secret2 ?? '' });
                                        setKeyFor('');
                                      }
                                    }}
                                  >
                                    <div className="flex-1 basis-44">
                                      <label htmlFor={`key-name-${c.id}`} className={label}>Key name</label>
                                      <input id={`key-name-${c.id}`} value={keyName} onChange={(e) => setKeyName(e.target.value)} maxLength={60} placeholder="DiceOps production" className={field} />
                                    </div>
                                    <div className="flex-[2] basis-72">
                                      <label htmlFor={`key-hook-${c.id}`} className={label}>Webhook URL (optional)</label>
                                      <input id={`key-hook-${c.id}`} type="url" value={keyHook} onChange={(e) => setKeyHook(e.target.value)} placeholder="https://your-app.com/api/dicedrop/webhook" className={field} />
                                    </div>
                                    <button type="submit" disabled={busy || !keyName.trim()} className={btnAccent}>Create key</button>
                                  </form>
                                ) : null}

                                {reveal && reveal.clientId === c.id ? (
                                  <div role="status" className="border-b border-divider bg-raised px-4 py-3">
                                    <div className="font-medium">Key created: {reveal.keyName}. Copy it now; it is shown only once.</div>
                                    <div className="mt-3 text-xs uppercase tracking-wider text-muted">API key</div>
                                    <code className="mt-1 block break-all font-mono text-[13px] text-accent">{reveal.key}</code>
                                    {reveal.secret ? (
                                      <>
                                        <div className="mt-3 text-xs uppercase tracking-wider text-muted">Webhook signing secret</div>
                                        <code className="mt-1 block break-all font-mono text-[13px] text-soft">{reveal.secret}</code>
                                      </>
                                    ) : null}
                                    <button type="button" className={`${btn} mt-4`} onClick={() => setReveal(null)}>I have copied it</button>
                                  </div>
                                ) : null}

                                {c.keys.length === 0 ? (
                                  <div className="px-4 py-4 font-mono text-[13px] text-muted">no api keys yet.</div>
                                ) : (
                                  c.keys.map((k) => (
                                    <div key={k.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-divider px-4 py-3 last:border-b-0">
                                      <div className="flex items-start gap-3.5">
                                        <span className="mt-[7px]"><Dot color={k.revoked_at ? TONE.muted : TONE.good} /></span>
                                        <div>
                                          <div className="flex flex-wrap items-baseline gap-x-3 font-mono text-[14px]">
                                            <span>{k.revoked_at ? 'key.off' : 'key.active'}</span>
                                            <span className="text-[13px] text-muted">{k.key_prefix}…</span>
                                          </div>
                                          <div className="mt-0.5 text-[13px] text-muted">
                                            {k.name} · {k.orders_24h} orders in 24h · last used {when(k.last_used_at)}
                                          </div>
                                        </div>
                                      </div>
                                      {k.revoked_at ? null : (
                                        <div className="flex flex-wrap items-center gap-2">
                                          <button type="button" className={btn} onClick={() => { setHookFor(hookFor === k.id ? '' : k.id); setHookUrl(k.webhook_url ?? ''); }}>
                                            {k.webhook_url ? 'Webhook' : 'Add webhook'}
                                          </button>
                                          <button
                                            type="button"
                                            className={btn}
                                            onClick={async () => {
                                              if (shown?.id === k.id) return setShown(null);
                                              const secret = await getSigningSecret(k.id);
                                              if (secret) setShown({ id: k.id, secret, copied: false });
                                              else setError('The signing secret could not be loaded. Try again.');
                                            }}
                                          >
                                            {shown?.id === k.id ? 'Hide secret' : 'Signing secret'}
                                          </button>
                                          <button
                                            type="button"
                                            disabled={busy}
                                            className={btn}
                                            title="Makes a new API key for this entry. The old key stops working; the webhook and signing secret stay."
                                            onClick={async () => {
                                              if (!window.confirm(`Make a new API key for "${k.name}"? The current key stops working right away.`)) return;
                                              const result = await run(() => rotateKey(k.id));
                                              if (result?.ok && result.secret) setReveal({ clientId: c.id, keyName: k.name, key: result.secret, secret: '' });
                                            }}
                                          >
                                            New key value
                                          </button>
                                          {k.webhook_url ? (
                                            <button
                                              type="button"
                                              disabled={busy}
                                              className={btn}
                                              onClick={async () => {
                                                const result = await run(() => sendTestPulse(k.id));
                                                if (result?.ok) {
                                                  setPulses({ id: c.id, lines: null });
                                                  setTimeout(() => void loadPulses(c.id), 12000);
                                                }
                                              }}
                                            >
                                              Send test pulse
                                            </button>
                                          ) : null}
                                          <button type="button" disabled={busy} className={btnDanger} onClick={() => void run(() => revokeKey(k.id))}>Switch off</button>
                                        </div>
                                      )}
                                      {shown?.id === k.id ? (
                                        <div className="flex w-full flex-wrap items-center gap-3 bg-raised px-3 py-2">
                                          <span className="text-xs uppercase tracking-wider text-muted">Webhook signing secret</span>
                                          <code className="min-w-0 flex-1 break-all font-mono text-[13px] text-soft">{shown.secret}</code>
                                          <button
                                            type="button"
                                            className={btnAccent}
                                            onClick={async () => {
                                              try {
                                                await navigator.clipboard.writeText(shown.secret);
                                                setShown({ ...shown, copied: true });
                                              } catch {
                                                setError('Copy did not work. Select the text and copy it by hand.');
                                              }
                                            }}
                                          >
                                            {shown.copied ? 'Copied' : 'Copy'}
                                          </button>
                                        </div>
                                      ) : null}
                                      {hookFor === k.id ? (
                                        <form
                                          className="flex w-full flex-wrap items-end gap-3"
                                          onSubmit={async (e) => {
                                            e.preventDefault();
                                            const result = await run(() => setKeyWebhook(k.id, hookUrl));
                                            if (result?.ok) setHookFor('');
                                          }}
                                        >
                                          <div className="flex-1 basis-72">
                                            <label htmlFor={`hook-${k.id}`} className={label}>Webhook URL</label>
                                            <input id={`hook-${k.id}`} type="url" value={hookUrl} onChange={(e) => setHookUrl(e.target.value)} placeholder="https://your-app.com/api/dicedrop/webhook" className={field} />
                                          </div>
                                          <button type="submit" disabled={busy} className={btnAccent}>Save</button>
                                        </form>
                                      ) : null}
                                    </div>
                                  ))
                                )}
                              </div>

                              {pays?.id === c.id ? (
                                <div className="mt-4 border border-edge bg-ink font-mono text-xs">
                                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-divider bg-panel/40 px-4 py-2 font-mono text-[11px] font-bold uppercase tracking-wide text-soft">
                                    <span>Payment history</span>
                                    {pays.data ? (
                                      <span className="font-normal normal-case tracking-normal text-muted">
                                        {pays.data.payments.length} payment{pays.data.payments.length === 1 ? '' : 's'} · balance {money(pays.data.balance_paid)} · credits {money(pays.data.credits_paid)} ({pays.data.credits_bought.toLocaleString()} bought) · total {money(pays.data.balance_paid + pays.data.credits_paid)}
                                      </span>
                                    ) : null}
                                  </div>
                                  {pays.data === null ? (
                                    <div className="px-4 py-2.5 text-muted">loading</div>
                                  ) : pays.data.payments.length === 0 ? (
                                    <div className="px-4 py-2.5 text-muted">no payments yet</div>
                                  ) : (
                                    <div className="max-h-80 overflow-y-auto">
                                      {pays.data.payments.map((p) => (
                                        <div key={p.id} className="flex items-center gap-3 border-b border-divider px-4 py-1.5 last:border-b-0">
                                          <span className="w-[190px] shrink-0 text-muted">
                                            {new Date(p.at).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                                          </span>
                                          <span className={`w-[70px] shrink-0 ${p.kind === 'balance' ? 'text-accent' : 'text-fg'}`}>{p.kind === 'balance' ? 'Balance' : 'Credits'}</span>
                                          <span className="w-[90px] shrink-0 text-right text-fg">{p.amount == null ? '—' : money(p.amount)}</span>
                                          <span className="w-[210px] shrink-0 text-muted">
                                            {p.kind === 'balance'
                                              ? `balance after ${p.balance_after == null ? '—' : money(p.balance_after)}`
                                              : `+${(p.credits ?? 0).toLocaleString()} credits · ${(p.balance_after ?? 0).toLocaleString()} after`}
                                          </span>
                                          <span className="min-w-0 flex-1 truncate text-muted" title={p.note ?? ''}>{p.note ?? ''}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              ) : null}

                              {pulses?.id === c.id ? (
                                <div className="mt-4 border border-edge bg-ink font-mono text-xs">
                                  <div className="border-b border-divider bg-panel/40 px-4 py-2 font-mono text-[11px] font-bold uppercase tracking-wide text-soft">Recent pulses</div>
                                  {pulses.lines === null ? (
                                    <div className="px-4 py-2.5 text-muted">loading</div>
                                  ) : pulses.lines.length === 0 ? (
                                    <div className="px-4 py-2.5 text-muted">no pulses sent yet</div>
                                  ) : (
                                    pulses.lines.map((p) => (
                                      <div key={p.id} className="flex items-center gap-3 border-b border-divider px-4 py-1.5 last:border-b-0">
                                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: p.status === 'sent' ? 'rgb(var(--good))' : p.status === 'failed' ? '#dc2626' : '#fde047' }} />
                                        <span className="w-[150px] shrink-0 text-muted">
                                          {new Date(p.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                                        </span>
                                        <span className="w-[170px] shrink-0 truncate text-fg">{p.event}</span>
                                        <span className="w-[90px] shrink-0 truncate text-accent">{p.dd_number ?? ''}</span>
                                        <span className="min-w-0 flex-1 truncate" style={{ color: p.status === 'failed' ? 'rgb(var(--bad))' : undefined }}>
                                          {p.status === 'sent' ? `delivered · ${p.response_code}` : p.status === 'failed' ? `gave up · ${p.last_error ?? ''}` : p.attempts > 0 ? `retrying · ${p.last_error ?? ''}` : 'sending'}
                                        </span>
                                        {p.status !== 'sent' ? (
                                          <button
                                            type="button"
                                            disabled={busy}
                                            className="shrink-0 text-accent underline"
                                            onClick={async () => {
                                              await run(() => resendPulse(p.id));
                                              setTimeout(() => void loadPulses(c.id), 12000);
                                            }}
                                          >
                                            resend
                                          </button>
                                        ) : null}
                                      </div>
                                    ))
                                  )}
                                </div>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <details className="mt-5 border border-line bg-panel">
        <summary className="min-h-[44px] cursor-pointer px-4 py-3 font-mono text-[13px] text-muted">how a client connects</summary>
        <pre className="overflow-x-auto border-t border-line bg-ink p-4 font-mono text-xs leading-relaxed text-soft">{snippet}</pre>
      </details>
    </>
  );
}
