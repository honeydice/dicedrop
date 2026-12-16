'use client';

import { type ChangeEvent, useMemo, useRef, useState } from 'react';
import type { OpsCard, OpsCards } from '@/lib/types';
import { AccessHead, Card, ErrorNote, btn, btnAccent, cardStatusClasses, td, th } from './ui';
import { usePaged } from './Pager';
import { useLive } from './useLive';

type Staged = { brand: string; value: number; code: string; order?: string; supplier?: string };
type Parsed = { rows: Staged[]; dup: number; bad: number };

const DENOMS = [10, 25, 50];
const STATUSES: OpsCard['status'][] = ['paused', 'new', 'assigned', 'used', 'lost', 'refunded'];
const FILTERS: Array<'all' | OpsCard['status']> = ['all', ...STATUSES];
const DENFILTERS: Array<'all' | number> = ['all', ...DENOMS];

// Every balance shows cents, with thousands separators: "$50.00", "$1,250.00", "$4.24".
function money2(n: number): string {
  return '$' + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function parseCsv(text: string): Parsed {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows: Staged[] = [];
  const seen = new Set<string>();
  let dup = 0;
  let bad = 0;
  // Where each column sits. Default is Brand, Value, Code, Order #, Supplier; a header row re-maps them by name,
  // so a supplier's own export (any column order) is read correctly.
  const col = { brand: 0, value: 1, code: 2, order: 3, supplier: 4 };
  // A real CSV split: a quoted cell may hold commas ("Face Value, in $"). Values some suppliers prefix with an
  // apostrophe so Excel keeps them as text ('AQJY...) have it removed.
  const cells = (l: string) => {
    const out: string[] = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) {
        if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim().replace(/^'+/, '').trim());
  };
  const head = lines.length ? cells(lines[0]) : [];
  const isHeader = head.some((h) => /^(brand|value|amount|code|claim code|order|order\s*(#|no|number|id)|supplier|vendor|pin|card\s*(number|no\.?|#|code)|face value.*|denomination)$/i.test(h));
  // Some suppliers (Card Depot) put the claim code under "Card Number" and leave a separate PIN column empty.
  let pinCol = -1;
  if (isHeader) {
    const find = (re: RegExp, not?: RegExp) => head.findIndex((h) => re.test(h) && !(not && not.test(h)));
    const set = (k: keyof typeof col, i: number) => { col[k] = i; };
    set('order', find(/order|invoice|receipt/i));
    set('supplier', find(/supplier|vendor|issuer|seller|store|source|merchant/i));
    const b = find(/brand|type|product/i); if (b >= 0) set('brand', b);
    const v = find(/value|amount|denom|face|price/i); if (v >= 0) set('value', v);
    const c = find(/code|claim|card\s*(number|no\.?|#)|serial/i, /order|pin|zip|postal/i);
    pinCol = find(/^pin$|pin\b/i, /order|zip|postal/i);
    if (c >= 0) set('code', c);
    else if (pinCol >= 0) { set('code', pinCol); pinCol = -1; }
  }
  for (const l of isHeader ? lines.slice(1) : lines) {
    if (/^brand\s*,/i.test(l)) continue; // header
    const p = cells(l);
    const brand = p[col.brand] || 'Amazon';
    const value = parseFloat((p[col.value] || '').replace(/[^0-9.]/g, ''));
    const code = p[col.code] || (pinCol >= 0 ? p[pinCol] : '');
    const order = col.order >= 0 ? p[col.order] || '' : '';
    const supplier = col.supplier >= 0 ? p[col.supplier] || '' : '';
    if (!code || !(value > 0)) {
      bad++;
      continue;
    }
    if (seen.has(code.toLowerCase())) {
      dup++;
      continue;
    }
    seen.add(code.toLowerCase());
    rows.push({ brand, value, code, order: order || undefined, supplier: supplier || undefined });
  }
  return { rows, dup, bad };
}

// Monochrome status chips — no color, just the theme's text.

// Datasheet grid — Access-style blocky table: raised sticky headers, hard gridlines.
const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle';

export function FundingView({ initial, initialError }: { initial: OpsCards; initialError: string }) {
  const { data, error, supabase, refresh } = useLive<OpsCards>('dd_ops_cards', undefined, initial, initialError);
  const fileRef = useRef<HTMLInputElement>(null);
  const [staged, setStaged] = useState<Parsed | null>(null);
  const [cashPaid, setCashPaid] = useState('');
  const [cashback, setCashback] = useState('');
  // Where the cards were bought and that supplier's order number: needed to chase a bad card with the issuer.
  const [supplier, setSupplier] = useState('');
  const [supOrder, setSupOrder] = useState('');
  const [sourcing, setSourcing] = useState('');
  // Cards typed in by hand (a supplier with no file to export): one order, any number of cards.
  const [manualOpen, setManualOpen] = useState(false);
  const [manualRows, setManualRows] = useState<{ value: string; code: string }[]>([{ value: '', code: '' }]);
  const manualBrand = 'Amazon';
  const SUPPLIERS = ['Card Center', 'G2A', 'Card Depot'];
  const [mSupplier, setMSupplier] = useState('Card Center');
  const [mOrder, setMOrder] = useState('');
  const [mPaid, setMPaid] = useState('');
  const [mRewards, setMRewards] = useState('');
  function closeManual() {
    setManualOpen(false);
    setManualRows([{ value: '', code: '' }]);
    setMOrder('');
    setMPaid('');
    setMRewards('');
  }
  // Saves the typed-in order straight to the library; the batch number is assigned on save.
  async function saveManual() {
    const seen = new Set<string>();
    const rows: Staged[] = [];
    for (const r of manualGood) {
      const code = cleanCode(r.code);
      if (seen.has(code)) continue;
      seen.add(code);
      rows.push({ brand: manualBrand, value: Number(r.value), code });
    }
    if (!rows.length || !mOrder.trim() || !(Number(mPaid) > 0)) return;
    setBusy(true);
    try {
      const { data: res, error: rpcErr } = await supabase.rpc('dd_cards_import', { p_cards: rows, p_supplier: mSupplier, p_order: mOrder.trim() });
      if (rpcErr) {
        setMsg({ text: rpcErr.message, tone: 'warn' });
        return;
      }
      const r = (res ?? {}) as { added?: number; skipped?: number; batch?: string | null; total_value?: number; batch_no?: number };
      const paid = Number(mPaid);
      const back = Number(mRewards) > 0 ? (Number(mRewards) / 100) * paid : 0;
      if (r.batch_no && r.added) {
        const { error: costErr } = await supabase.rpc('dd_ops_batch_cost', { p_batch_no: r.batch_no, p_cash_paid: paid, p_cashback: back > 0 ? back : null });
        if (costErr) setMsg({ text: `Cards saved, but the price paid did not record: ${costErr.message}`, tone: 'warn' });
      }
      closeManual();
      setFilt('new');
      setDen('all');
      setMsg({
        text: r.added
          ? `✓ ${r.batch} saved — ${r.added} cards · ${money2(r.total_value ?? 0)} live${r.skipped ? ` · ${r.skipped} skipped` : ''}`
          : `Nothing added — ${r.skipped ?? 0} already in the library.`,
        tone: r.added ? 'ok' : 'warn',
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const cleanCode = (c: string) => c.replace(/\s+/g, '').replace(/^'+/, '').toUpperCase();
  const manualGood = manualRows.filter((r) => Number(r.value) > 0 && cleanCode(r.code).length >= 8);
  const manualTotal = manualGood.reduce((t, r) => t + Number(r.value), 0);
  const setManualRow = (i: number, patch: Partial<{ value: string; code: string }>) =>
    setManualRows((rows) => rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  // Pasting several lines into a code box fills one card per line ("CODE" or "CODE 25" or "25, CODE").
  function pasteManual(i: number, text: string): boolean {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return false;
    const fallback = manualRows[i]?.value || '';
    const made = lines.map((l) => {
      const parts = l.split(/[\s,;\t]+/).filter(Boolean);
      const amount = parts.find((x) => /^\$?\d+(\.\d{1,2})?$/.test(x) && x.replace('$', '').length <= 6);
      const code = parts.filter((x) => x !== amount).join('');
      return { value: amount ? amount.replace('$', '') : fallback, code };
    });
    setManualRows((rows) => [...rows.slice(0, i), ...made, ...rows.slice(i + 1)]);
    return true;
  }
  // Amazon's answer for a rejected card: its words and the picture taken on the redeem page, for the card issuer.
  const [proof, setProof] = useState<{ image: string | null; said: string | null; at: string | null; account: string | null; code_tail: string; supplier: string | null; supplier_order: string | null; face: number } | null>(null);
  async function openProof(id: string) {
    const { data: res, error: rpcErr } = await supabase.rpc('dd_ops_card_proof', { p_card: id });
    if (rpcErr || !res) setMsg({ text: rpcErr?.message ?? 'That proof could not be loaded.', tone: 'warn' });
    else setProof(res as NonNullable<typeof proof>);
  }
  const [srcSupplier, setSrcSupplier] = useState('');
  const [srcOrder, setSrcOrder] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [filt, setFilt] = useState<'all' | OpsCard['status']>('all');
  const [den, setDen] = useState<'all' | number>('all');
  // Click-to-sort on a column: none → ascending (least) → descending (most) → none.
  const [sortCol, setSortCol] = useState<'face' | 'remaining' | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const s = data.stats;

  // Default order when no column sort is active: New first, then Assigned, then used/empty, then lost.
  const STATUS_RANK: Record<OpsCard['status'], number> = { paused: -1, new: 0, assigned: 1, used: 2, lost: 3, refunded: 4 };
  const remainingVal = (c: OpsCard) => (c.status === 'new' ? c.face_value : c.status === 'used' ? 0 : c.remaining);

  const rows = useMemo(() => {
    const filtered = data.cards.filter((c) => (filt === 'all' ? c.status !== 'lost' && c.status !== 'refunded' : c.status === filt) && (den === 'all' || c.face_value === den));
    if (sortCol) {
      const val = (c: OpsCard) => (sortCol === 'face' ? c.face_value : remainingVal(c));
      return [...filtered].sort((a, b) => (sortDir === 'asc' ? val(a) - val(b) : val(b) - val(a)));
    }
    // Stable sort by status rank keeps the incoming newest-first order inside each group.
    return [...filtered].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.cards, filt, den, sortCol, sortDir]);
  const { shown, pager } = usePaged(rows, `${filt}:${den}:${sortCol}:${sortDir}`, 50);

  // Header click cycles the sort state for a column: off → asc → desc → off.
  function toggleSort(col: 'face' | 'remaining') {
    if (sortCol !== col) { setSortCol(col); setSortDir('asc'); }
    else if (sortDir === 'asc') setSortDir('desc');
    else { setSortCol(null); setSortDir('asc'); }
  }
  const caret = (col: 'face' | 'remaining') => (sortCol !== col ? '↕' : sortDir === 'asc' ? '↑' : '↓');

  function review(text: string, fileName = '') {
    const parsed = parseCsv(text);
    if (!parsed.rows.length) {
      setStaged(null);
      setMsg({ text: 'Nothing to import — check the file format (Brand, Value, Code).', tone: 'warn' });
      return;
    }
    setMsg(null);
    setStaged(parsed);
    // Pre-fill the supplier and its order number when the file carries one value for every card.
    const only = (k: 'order' | 'supplier') => { const u = Array.from(new Set(parsed.rows.map((r) => r[k] || ''))); return u.length === 1 ? u[0] : ''; };
    // A supplier's export often carries its name and order number in the file name, e.g.
    // "CardDepot_LKXHN6AE_cards_12-15-2026.csv": use them when the file itself has no such columns.
    const hint = fileName.match(/^([A-Za-z][A-Za-z ]*?)[_-]([A-Z0-9]{5,14})[_-]cards?(?![A-Za-z])/i);
    const hintSupplier = hint ? hint[1].replace(/([a-z])([A-Z])/g, '$1 $2').trim() : '';
    setSupOrder(only('order') || (hint ? hint[2].toUpperCase() : ''));
    setSupplier(only('supplier') || hintSupplier);
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    const name = f.name.toLowerCase();
    try {
      if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
        // Excel / Numbers export — convert the first sheet to CSV, then reuse the CSV parser.
        const XLSX = await import('xlsx');
        const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        review(XLSX.utils.sheet_to_csv(sheet), f.name);
      } else {
        review(await f.text(), f.name);
      }
    } catch {
      setMsg({ text: 'Could not read that file. Export it as CSV or .xlsx and try again.', tone: 'warn' });
    }
    e.target.value = '';
  }

  async function save() {
    if (!staged) return;
    setBusy(true);
    try {
      const { data: res, error: rpcErr } = await supabase.rpc('dd_cards_import', { p_cards: staged.rows, p_supplier: supplier.trim() || null, p_order: supOrder.trim() || null });
      if (rpcErr) {
        setMsg({ text: rpcErr.message, tone: 'warn' });
        return;
      }
      const r = (res ?? {}) as { added?: number; skipped?: number; batch?: string | null; total_value?: number; batch_no?: number };
      // If WSM's acquisition cost was entered, record it so DiceDrop's card margin is tracked.
      const paid = Number(cashPaid);
      const backPct = Number(cashback);
      // Cashback is entered as a % of the amount paid (or face value if no cash price was entered).
      const back = backPct > 0 ? (backPct / 100) * (paid > 0 ? paid : (r.total_value ?? stagedValue)) : 0;
      if (r.batch_no && (paid > 0 || back > 0)) {
        await supabase.rpc('dd_ops_batch_cost', { p_batch_no: r.batch_no, p_cash_paid: paid > 0 ? paid : null, p_cashback: back > 0 ? back : null });
      }
      setStaged(null);
      setManualRows([{ value: '', code: '' }]);
      setCashPaid('');
      setCashback('');
      setSupplier('');
      setSupOrder('');
      setFilt('new');
      setDen('all');
      setMsg({
        text: r.added
          ? `✓ ${r.batch} saved — ${r.added} cards · ${money2(r.total_value ?? 0)} live${r.skipped ? ` · ${r.skipped} skipped` : ''}`
          : `Nothing added — ${r.skipped ?? 0} already in the library.`,
        tone: r.added ? 'ok' : 'warn',
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  // A paused card: put it back in use, swap in a replacement code from the issuer, or write it off.
  const [replacing, setReplacing] = useState('');
  // Remove a card that is not on an account yet: refunded by the supplier, or written off as a loss.
  const [removing, setRemoving] = useState<OpsCard | null>(null);
  async function removeCard(how: 'refunded' | 'writeoff') {
    if (!removing) return;
    const card = removing;
    setBusy(true);
    setMsg(null);
    try {
      const { error: rpcErr } = await supabase.rpc('dd_ops_card_remove', { p_card: card.id, p_how: how });
      if (rpcErr) {
        setMsg({ text: rpcErr.message, tone: 'warn' });
        return;
      }
      setMsg({
        text: how === 'refunded'
          ? `✓ ${money2(card.face_value)} card removed as refunded — its cost is off the dashboard.`
          : `✓ ${money2(card.face_value)} card written off as a loss — it is on the lost page.`,
        tone: 'ok',
      });
      await refresh();
    } finally {
      setRemoving(null);
      setBusy(false);
    }
  }
  const [newCode, setNewCode] = useState('');
  async function reviewCard(id: string, action: 'activate' | 'replace' | 'lost' | 'pause', code?: string) {
    setBusy(true);
    setMsg(null);
    try {
      const { error: rpcErr } = await supabase.rpc('dd_ops_card_review', { p_card: id, p_action: action, p_code: code ?? null });
      if (rpcErr) setMsg({ text: rpcErr.message, tone: 'warn' });
      else {
        setMsg({ text: action === 'activate' ? 'Card activated.' : action === 'replace' ? 'Code replaced · card is back in use.' : action === 'pause' ? 'Card paused.' : 'Card written off.', tone: 'ok' });
        setReplacing('');
        setNewCode('');
        setRevealed((m) => { const n = { ...m }; delete n[id]; return n; });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const pausedCards = data.cards.filter((c) => c.status === 'paused');

  async function reveal(id: string) {
    const { data: code } = await supabase.rpc('dd_cards_reveal', { p_id: id });
    if (code) setRevealed((m) => ({ ...m, [id]: String(code) }));
  }

  // The file did not carry an order number for every card and none has been typed yet: ask before saving.
  const missingOrder = !!staged && !supOrder.trim() && staged.rows.some((r) => !r.order);
  async function saveSource(id: string) {
    setBusy(true);
    try {
      const { data: res, error: rpcErr } = await supabase.rpc('dd_ops_card_source', { p_card: id, p_supplier: srcSupplier, p_order: srcOrder });
      if (rpcErr) setMsg({ text: rpcErr.message, tone: 'warn' });
      else {
        const n = (res as { cards?: number } | null)?.cards ?? 1;
        setMsg({ text: `Supplier order saved on ${n} card${n === 1 ? '' : 's'} from that import.`, tone: 'ok' });
        setSourcing('');
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const stagedValue = staged ? staged.rows.reduce((a, c) => a + c.value, 0) : 0;
  const stagedBy = useMemo(() => {
    const by: Record<number, number> = {};
    staged?.rows.forEach((c) => (by[c.value] = (by[c.value] || 0) + 1));
    return by;
  }, [staged]);

  return (
    <>
      <AccessHead
        title="Funding"
        meta={`${s.total_cards} card${s.total_cards === 1 ? '' : 's'} · ${money2(s.new_balance)} new balance`}
        stats={[
          { label: 'New Balance', value: money2(s.new_balance), hint: `${s.new_count} Cards` },
          { label: 'Assigned Balance', value: money2(s.assigned_balance), hint: `${s.assigned_accounts} Accounts` },
          { label: 'Spend', value: money2(s.spend) },
          { label: 'Loss', value: money2(s.loss), hint: `${s.loss_accounts} lost accounts` },
        ]}
      />
      <ErrorNote message={error} />
      {removing ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:p-10" onMouseDown={(e) => e.target === e.currentTarget && !busy && setRemoving(null)}>
          <div role="dialog" aria-modal="true" aria-label="Remove this card" className="w-full max-w-lg border border-line bg-panel">
            <div className="border-b border-line px-4 py-3 font-mono text-[12px] text-soft">
              <div className="font-bold text-fg">Remove card {removing.code_mask} · {money2(removing.face_value)}</div>
              <div className="mt-1 text-muted">
                {removing.supplier || removing.supplier_order ? `${removing.supplier ?? ''} ${removing.supplier_order ? 'order ' + removing.supplier_order : ''}`.trim() : 'Was this card refunded?'}
              </div>
            </div>
            <div className="flex flex-col gap-3 px-4 py-4">
              <button className="border border-accent bg-accent px-3 py-2 text-left font-mono text-[12px] text-onaccent disabled:opacity-40" disabled={busy} onClick={() => removeCard('refunded')}>
                <span className="font-bold">Refunded</span>
                <span className="mt-0.5 block opacity-80">The supplier gave the money back. The card and what it cost come off the dashboard numbers.</span>
              </button>
              <button className="border border-dangerline bg-raised px-3 py-2 text-left font-mono text-[12px] text-bad disabled:opacity-40" disabled={busy} onClick={() => removeCard('writeoff')}>
                <span className="font-bold">Write off</span>
                <span className="mt-0.5 block opacity-80">The money is gone. {money2(removing.remaining ?? removing.face_value)} is recorded as a loss and the card moves to the lost page.</span>
              </button>
              <button className={btn} disabled={busy} onClick={() => setRemoving(null)}>Cancel</button>
            </div>
          </div>
        </div>
      ) : null}

      {proof ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:p-10" onMouseDown={(e) => e.target === e.currentTarget && setProof(null)}>
          <div role="dialog" aria-modal="true" aria-label="What Amazon said about this card" className="w-full max-w-4xl overflow-hidden border border-line bg-panel">
            <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
              <div className="font-mono text-[12px] text-soft">
                <div className="font-bold text-fg">card ending {proof.code_tail} · {money2(proof.face)} · Amazon would not accept it</div>
                <div className="mt-1 text-muted">
                  {proof.account ? `tried on ${proof.account}` : ''}{proof.at ? ` · ${new Date(proof.at).toLocaleString()}` : ''}
                  {proof.supplier_order ? ` · ${proof.supplier ? proof.supplier + ' ' : ''}order ${proof.supplier_order}` : ''}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {proof.image ? (
                  <a className={btn} href={`data:image/jpeg;base64,${proof.image}`} download={`amazon-rejected-card-${proof.code_tail}.jpg`}>download screenshot</a>
                ) : null}
                <button type="button" className={btn} onClick={() => setProof(null)}>close</button>
              </div>
            </div>
            <p className="m-0 border-b border-line px-4 py-3 font-mono text-[13px] text-fg">
              <span className="text-muted">Amazon said: </span>{proof.said || 'no message was captured for this card yet'}
            </p>
            {proof.image ? (
              <img src={`data:image/jpeg;base64,${proof.image}`} alt={`Amazon's answer for the card ending ${proof.code_tail}`} className="block w-full" />
            ) : (
              <p className="m-0 px-4 py-6 font-mono text-[12px] text-muted">No screenshot yet. One is saved automatically the next time this card is tried: press activate and it will be captured if Amazon rejects it again.</p>
            )}
          </div>
        </div>
      ) : null}

      {pausedCards.length ? (
        <button
          type="button"
          onClick={() => setFilt('paused')}
          className="mb-4 block w-full border px-4 py-3 text-left font-mono text-[13px] font-bold"
          style={{ borderColor: '#dc2626', background: 'rgba(220,38,38,0.12)', color: '#f87171' }}
        >
          ⚠ {pausedCards.length} gift card{pausedCards.length === 1 ? ' is' : 's are'} paused for review · Amazon rejected {pausedCards.length === 1 ? 'it' : 'them'} twice · click to see {pausedCards.length === 1 ? 'it' : 'them'}, then activate or replace
        </button>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
          hidden
          onChange={onFile}
        />
        <button className={btnAccent} onClick={() => fileRef.current?.click()}>⬆ Import CSV / Excel</button>
        <button className={btn} onClick={() => { setStaged(null); setManualOpen((o) => !o); }} title="Type cards in by hand when the supplier has no file to export">＋ Add Cards</button>
        <a href="/funding/ledger" className={btn}>Ledger →</a>
        {msg ? <span className={`font-mono text-[12px] ${msg.tone === 'ok' ? 'text-fg' : 'text-warn'}`}>{msg.text}</span> : null}
      </div>

      {manualOpen ? (
        <div className="mb-4">
          <Card title="Add Cards">
            <div className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3 sm:px-5">
              <div>
                <label htmlFor="m-supplier" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Supplier</label>
                <select id="m-supplier" value={mSupplier} onChange={(e) => setMSupplier(e.target.value)} className="w-40 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg">
                  {SUPPLIERS.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="m-order" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Order number</label>
                <input id="m-order" value={mOrder} onChange={(e) => setMOrder(e.target.value)} placeholder="from the supplier" autoComplete="off" className="w-56 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
              </div>
              <div>
                <label htmlFor="m-paid" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Total price paid</label>
                <input id="m-paid" type="number" min="0" step="0.01" inputMode="decimal" value={mPaid} onChange={(e) => setMPaid(e.target.value)} placeholder="0.00" className="w-32 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
              </div>
              <div>
                <label htmlFor="m-rewards" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Card rewards %</label>
                <input id="m-rewards" type="number" min="0" step="0.01" inputMode="decimal" value={mRewards} onChange={(e) => setMRewards(e.target.value)} placeholder="optional" className="w-28 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
              </div>
            </div>
            <div className="px-4 py-3 sm:px-5">
              <div className="mb-2 flex gap-2 font-mono text-[11px] uppercase tracking-wide text-muted">
                <span className="w-6" />
                <span className="w-[7.25rem]">Face value</span>
                <span>Claim code</span>
              </div>
              <div className="flex flex-col gap-2">
                {manualRows.map((r, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2">
                    <span className="w-6 text-right font-mono text-[12px] text-muted">{i + 1}</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-[13px] text-muted">$</span>
                      <input
                        aria-label={`Card ${i + 1} face value`}
                        type="number" min="0" step="0.01" inputMode="decimal"
                        value={r.value}
                        onChange={(e) => setManualRow(i, { value: e.target.value })}
                        placeholder="25"
                        className="w-24 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg"
                      />
                    </div>
                    <input
                      aria-label={`Card ${i + 1} claim code`}
                      value={r.code}
                      onChange={(e) => setManualRow(i, { code: e.target.value })}
                      onPaste={(e) => { if (pasteManual(i, e.clipboardData.getData('text'))) e.preventDefault(); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && i === manualRows.length - 1) setManualRows((rows) => [...rows, { value: rows[rows.length - 1]?.value ?? '', code: '' }]);
                      }}
                      placeholder="claim code"
                      autoCapitalize="characters" autoComplete="off" spellCheck={false}
                      className="min-w-[14rem] flex-1 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg"
                    />
                    <button
                      className="border border-edge bg-raised px-2 py-1 font-mono text-[11px] text-muted hover:text-fg disabled:opacity-40"
                      disabled={manualRows.length === 1}
                      onClick={() => setManualRows((rows) => rows.filter((_, n) => n !== i))}
                      aria-label={`Remove card ${i + 1}`}
                    >
                      remove
                    </button>
                  </div>
                ))}
              </div>
              <div className="mt-3">
                <button className={btn} onClick={() => setManualRows((rows) => [...rows, { value: rows[rows.length - 1]?.value ?? '', code: '' }])}>＋ add card</button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3 sm:px-5">
              <button className={btnAccent} onClick={saveManual} disabled={busy || !manualGood.length || !mOrder.trim() || !(Number(mPaid) > 0)}>✓ Save cards</button>
              <button className={btn} onClick={closeManual} disabled={busy}>Cancel</button>
              <span className="font-mono text-[12px] text-soft">
                {manualGood.length} card{manualGood.length === 1 ? '' : 's'} · {money2(manualTotal)} face value
                {Number(mPaid) > 0 && manualTotal > 0 ? ` · paid ${money2(Number(mPaid))} · ${(((manualTotal - Number(mPaid)) / manualTotal) * 100).toFixed(1)}% under face` : ''}
                {' · batch number assigned on save'}
              </span>
            </div>
          </Card>
        </div>
      ) : null}

      {staged ? (
        <div className="mb-4">
          <Card title="review import — confirm before it goes live">
            <div className="flex flex-wrap gap-5 border-b border-line px-4 py-3 font-mono text-[12px] text-soft sm:px-5">
              <span>
                <b className="text-fg">{staged.rows.length}</b> cards
              </span>
              <span>
                <b className="text-fg">{money2(stagedValue)}</b> total
              </span>
              <span className="text-muted">
                {Object.keys(stagedBy)
                  .map(Number)
                  .sort((a, b) => a - b)
                  .map((d) => `${stagedBy[d]} × $${d}`)
                  .join(' · ')}
              </span>
              {staged.dup ? <span className="text-warn">{staged.dup} duplicate in file</span> : null}
              {staged.bad ? <span className="text-warn">{staged.bad} unreadable</span> : null}
            </div>
            <div className="max-h-[320px] overflow-auto">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 bg-panel">
                  <tr className="border-b border-line">
                    <th className={`${th} w-12`}>#</th>
                    <th className={th}>Brand</th>
                    <th className={th}>Value</th>
                    <th className={th}>Code</th>
                  </tr>
                </thead>
                <tbody>
                  {staged.rows.slice(0, 200).map((c, i) => (
                    <tr key={c.code + i} className="border-b border-divider last:border-b-0">
                      <td className={`${td} font-mono text-muted`}>{i + 1}</td>
                      <td className={td}>{c.brand}</td>
                      <td className={`${td} font-mono font-semibold`}>{money2(c.value)}</td>
                      <td className={`${td} font-mono text-soft`}>{c.code}</td>
                    </tr>
                  ))}
                  {staged.rows.length > 200 ? (
                    <tr>
                      <td className={`${td} text-center font-mono text-muted`} colSpan={4}>
                        + {staged.rows.length - 200} more…
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-end gap-4 border-t border-line px-4 py-3 sm:px-5">
              <div>
                <label htmlFor="batch-order" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Supplier order # {missingOrder ? <span className="text-warn">· required</span> : null}</label>
                <input id="batch-order" value={supOrder} onChange={(e) => setSupOrder(e.target.value)} placeholder={staged.rows.some((r) => r.order) ? 'for cards without one in the file' : 'order number from the supplier'} className={`w-56 border bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg ${missingOrder ? 'border-warn' : 'border-edge'}`} />
              </div>
              <div>
                <label htmlFor="batch-supplier" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Supplier</label>
                <input id="batch-supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)} placeholder="Card Center" className="w-40 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
              </div>
              <div>
                <label htmlFor="batch-paid" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Cash paid (WSM)</label>
                <input id="batch-paid" type="number" min="0" step="0.01" value={cashPaid} onChange={(e) => setCashPaid(e.target.value)} placeholder={money2(stagedValue)} className="w-32 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
              </div>
              <div>
                <label htmlFor="batch-cashback" className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-muted">Cashback %</label>
                <div className="flex items-center gap-1">
                  <input id="batch-cashback" type="number" min="0" step="0.01" value={cashback} onChange={(e) => setCashback(e.target.value)} placeholder="2" className="w-24 border border-edge bg-ink px-2.5 py-1.5 font-mono text-[13px] text-fg" />
                  <span className="font-mono text-[13px] text-muted">%</span>
                </div>
              </div>
              {Number(cashPaid) > 0 ? (
                <span className="font-mono text-[12px] text-good">
                  margin {money2(stagedValue - Number(cashPaid) + (Number(cashback) || 0) / 100 * Number(cashPaid))}
                  {Number(cashback) > 0 ? ` · ${money2((Number(cashback) || 0) / 100 * Number(cashPaid))} back` : ''}
                </span>
              ) : null}
              <button className={btnAccent} onClick={save} disabled={busy || missingOrder} title={missingOrder ? 'Enter the supplier order number first' : undefined}>
                {busy ? 'Saving…' : '✓ Save to library'}
              </button>
              <button className={btn} onClick={() => { setStaged(null); setCashPaid(''); setCashback(''); }} disabled={busy}>
                Cancel
              </button>
              <span className="font-mono text-[11px] text-muted">cost is optional — leave blank for client-bought cards</span>
            </div>
          </Card>
        </div>
      ) : null}

      <Card
        title="card library"
        right={
          <div className="flex flex-wrap items-center gap-1.5">
            {FILTERS.map((f) => (
              <button
                key={f}
                onClick={() => setFilt(f)}
                className={`border px-2.5 py-1 font-mono text-[11px] ${filt === f ? 'border-accent bg-accent text-onaccent' : 'border-line bg-chip text-muted'}`}
              >
                {f}
              </button>
            ))}
            <span className="w-1" />
            {DENFILTERS.map((d) => (
              <button
                key={d}
                onClick={() => setDen(d)}
                className={`border px-2 py-1 font-mono text-[11px] ${den === d ? 'border-accent bg-accent text-onaccent' : 'border-line bg-chip text-muted'}`}
              >
                {d === 'all' ? 'all $' : `$${d}`}
              </button>
            ))}
          </div>
        }
      >
        <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
          <table className="w-full border-separate border-spacing-0">
            <thead>
              <tr>
                <th className={DS_TH}><span className={DS_TH_INNER}>Code</span></th>
                <th className={DS_TH}>
                  <button type="button" onClick={() => toggleSort('face')}
                    className={`${DS_TH_INNER} flex w-full items-center gap-1 hover:text-fg ${sortCol === 'face' ? 'text-accent' : ''}`}>
                    Face <span className="text-[10px] opacity-70">{caret('face')}</span>
                  </button>
                </th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>On account</span></th>
                <th className={DS_TH}>
                  <button type="button" onClick={() => toggleSort('remaining')}
                    className={`${DS_TH_INNER} flex w-full items-center gap-1 hover:text-fg ${sortCol === 'remaining' ? 'text-accent' : ''}`}>
                    Remaining <span className="text-[10px] opacity-70">{caret('remaining')}</span>
                  </button>
                </th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Batch</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Supplier · order #</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Loaded</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td className="border-b border-line px-2.5 py-10 text-center font-mono text-muted" colSpan={8}>
                    {data.cards.length ? 'no cards match' : 'no cards yet — import a CSV to get started'}
                  </td>
                </tr>
              ) : (
                shown.map((c) => (
                  <tr key={c.id} className="bg-ink even:bg-panel/40 hover:bg-raised">
                    <td className={`${DS_TD} font-mono text-soft`}>
                      {revealed[c.id] ?? c.code_mask}
                      {revealed[c.id] ? null : (
                        <button
                          className="ml-2 border border-edge bg-raised px-1.5 text-[10px] text-muted hover:text-fg"
                          onClick={() => reveal(c.id)}
                        >
                          reveal
                        </button>
                      )}
                    </td>
                    <td className={`${DS_TD} font-mono font-semibold`}>{money2(c.face_value)}</td>
                    <td className={DS_TD}>
                      <span className={`inline-block border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${cardStatusClasses(c.status)}`} title={c.note ?? undefined}>{c.status}</span>
                      {c.amazon_said || c.has_proof ? (
                        <button
                          className="ml-2 border border-edge bg-raised px-2 py-0.5 font-mono text-[10px] text-soft hover:text-fg"
                          title={c.amazon_said ? `Amazon said: ${c.amazon_said}` : 'What Amazon showed when this card was tried'}
                          onClick={() => openProof(c.id)}
                        >
                          {c.has_proof ? 'what Amazon said · screenshot' : 'what Amazon said'}
                        </button>
                      ) : null}
                      {(c.status === 'new' || c.status === 'paused') && !c.account_label ? (
                        <button className="ml-2 border border-edge bg-raised px-2 py-0.5 align-middle font-mono text-[10px] text-muted hover:text-bad disabled:opacity-40" disabled={busy} title="Take this card out of the library: refunded by the supplier, or written off" onClick={() => setRemoving(c)}>remove</button>
                      ) : null}
                      {c.status === 'paused' ? (
                        <span className="ml-2 inline-flex flex-wrap items-center gap-1.5 align-middle">
                          {replacing === c.id ? (
                            <>
                              <input
                                autoFocus
                                value={newCode}
                                onChange={(e) => setNewCode(e.target.value)}
                                placeholder="replacement code"
                                className="w-44 border border-edge bg-ink px-2 py-0.5 font-mono text-[11px] text-fg"
                              />
                              <button className="border border-accent bg-accent px-2 py-0.5 font-mono text-[10px] text-onaccent disabled:opacity-40" disabled={busy || newCode.trim().length < 8} onClick={() => reviewCard(c.id, 'replace', newCode)}>save</button>
                              <button className="border border-edge bg-raised px-2 py-0.5 font-mono text-[10px] text-muted" onClick={() => { setReplacing(''); setNewCode(''); }}>cancel</button>
                            </>
                          ) : (
                            <>
                              <button className="border border-accent bg-accent px-2 py-0.5 font-mono text-[10px] text-onaccent disabled:opacity-40" disabled={busy} title="The card is fine: put it back in use. It gets two fresh tries." onClick={() => reviewCard(c.id, 'activate')}>activate</button>
                              <button className="border border-edge bg-raised px-2 py-0.5 font-mono text-[10px] text-soft hover:text-fg disabled:opacity-40" disabled={busy} title="Enter the replacement code from the card issuer" onClick={() => { setReplacing(c.id); setNewCode(''); }}>replace</button>
                              <button className="border border-dangerline bg-raised px-2 py-0.5 font-mono text-[10px] text-bad disabled:opacity-40" disabled={busy} title="Write this card off as a loss" onClick={() => reviewCard(c.id, 'lost')}>write off</button>
                            </>
                          )}
                        </span>
                      ) : null}
                    </td>
                    <td className={`${DS_TD} font-mono text-muted`}>{c.account_label ?? '—'}</td>
                    <td className={`${DS_TD} font-mono ${c.status === 'used' || c.status === 'lost' ? 'text-bad' : ''}`}>
                      {money2(c.status === 'new' ? c.face_value : c.status === 'used' ? 0 : c.remaining)}
                    </td>
                    <td className={`${DS_TD} font-mono text-[12px] text-muted`}>{c.batch ?? '—'}</td>
                    <td className={`${DS_TD} font-mono text-[12px] text-soft`}>
                      {sourcing === c.id ? (
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <input value={srcSupplier} onChange={(e) => setSrcSupplier(e.target.value)} placeholder="supplier" className="w-28 border border-edge bg-ink px-2 py-0.5 font-mono text-[11px] text-fg" />
                          <input autoFocus value={srcOrder} onChange={(e) => setSrcOrder(e.target.value)} placeholder="order #" className="w-36 border border-edge bg-ink px-2 py-0.5 font-mono text-[11px] text-fg" />
                          <button className="border border-accent bg-accent px-2 py-0.5 font-mono text-[10px] text-onaccent disabled:opacity-40" disabled={busy || !srcOrder.trim()} title="Saves on this card and fills the rest of the same import where nothing is recorded" onClick={() => saveSource(c.id)}>save</button>
                          <button className="border border-edge bg-raised px-2 py-0.5 font-mono text-[10px] text-muted" onClick={() => setSourcing('')}>cancel</button>
                        </span>
                      ) : (
                        <>
                          {c.supplier_order ? `${c.supplier ? c.supplier + ' · ' : ''}${c.supplier_order}` : <span className="text-muted">—</span>}
                          <button
                            className="ml-2 border border-edge bg-raised px-1.5 text-[10px] text-muted hover:text-fg"
                            onClick={() => { setSourcing(c.id); setSrcSupplier(c.supplier ?? ''); setSrcOrder(c.supplier_order ?? ''); }}
                          >
                            {c.supplier_order ? 'edit' : 'add'}
                          </button>
                        </>
                      )}
                    </td>
                    <td className={`${DS_TD} font-mono text-[12px] text-muted`}>{c.loaded}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {pager ?? (
          <div className="flex items-center justify-between border-t border-line px-4 py-2.5 font-mono text-[11px] text-muted sm:px-5">
            <span>
              {rows.length} card{rows.length === 1 ? '' : 's'}
            </span>
            <span>{sortCol ? `${sortCol === 'face' ? 'face' : 'remaining'} ${sortDir === 'asc' ? 'low → high' : 'high → low'}` : 'new → assigned → empty'}</span>
          </div>
        )}
      </Card>
    </>
  );
}
