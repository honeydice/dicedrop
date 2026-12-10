'use client';

import { type ChangeEvent, useMemo, useRef, useState } from 'react';
import { money } from '@/lib/format';
import type { OpsCard, OpsCards } from '@/lib/types';
import { Card, ErrorNote, PageHead, Tile, btn, btnAccent, td, th } from './ui';
import { useLive } from './useLive';

type Staged = { brand: string; value: number; code: string };
type Parsed = { rows: Staged[]; dup: number; bad: number };

const DENOMS = [10, 25, 50];
const STATUSES: OpsCard['status'][] = ['new', 'assigned', 'used', 'lost'];
const FILTERS: Array<'all' | OpsCard['status']> = ['all', ...STATUSES];
const DENFILTERS: Array<'all' | number> = ['all', ...DENOMS];

const SAMPLE = `Brand,Value,Code
Amazon,$10.00,TD3CV9X79WP5AR
Amazon,$10.00,H5CA43H6ZG3KAL
Amazon,$25.00,9QP4LX7742VVKK
Amazon,$50.00,4471MINAQ3KAL8`;

function dollars(n: number): string {
  return '$' + Math.round(n).toLocaleString();
}

// Clean balance: "$10" when whole, "$4.24" when there are cents.
function bal(n: number): string {
  return n % 1 === 0 ? '$' + n.toLocaleString() : '$' + n.toFixed(2);
}

function parseCsv(text: string): Parsed {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows: Staged[] = [];
  const seen = new Set<string>();
  let dup = 0;
  let bad = 0;
  for (const l of lines) {
    if (/^brand\s*,/i.test(l)) continue; // header
    const p = l.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
    const brand = p[0] || 'Amazon';
    const value = parseFloat((p[1] || '').replace(/[^0-9.]/g, ''));
    const code = p[2];
    if (!code || !(value > 0)) {
      bad++;
      continue;
    }
    if (seen.has(code.toLowerCase())) {
      dup++;
      continue;
    }
    seen.add(code.toLowerCase());
    rows.push({ brand, value, code });
  }
  return { rows, dup, bad };
}

const PILL: Record<OpsCard['status'], string> = {
  new: 'text-teal-300 bg-teal-950/60',
  assigned: 'text-accent bg-accent/15',
  used: 'text-muted bg-raised',
  lost: 'text-bad bg-bad/15',
};

export function FundingView({ initial, initialError }: { initial: OpsCards; initialError: string }) {
  const { data, error, supabase, refresh } = useLive<OpsCards>('dd_ops_cards', undefined, initial, initialError);
  const fileRef = useRef<HTMLInputElement>(null);
  const [staged, setStaged] = useState<Parsed | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [filt, setFilt] = useState<'all' | OpsCard['status']>('all');
  const [den, setDen] = useState<'all' | number>('all');

  const s = data.stats;

  const rows = useMemo(() => {
    return data.cards.filter((c) => (filt === 'all' || c.status === filt) && (den === 'all' || c.face_value === den));
  }, [data.cards, filt, den]);

  function review(text: string) {
    const parsed = parseCsv(text);
    if (!parsed.rows.length) {
      setStaged(null);
      setMsg({ text: 'Nothing to import — check the file format (Brand, Value, Code).', tone: 'warn' });
      return;
    }
    setMsg(null);
    setStaged(parsed);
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
        review(XLSX.utils.sheet_to_csv(sheet));
      } else {
        review(await f.text());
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
      const { data: res, error: rpcErr } = await supabase.rpc('dd_cards_import', { p_cards: staged.rows });
      if (rpcErr) {
        setMsg({ text: rpcErr.message, tone: 'warn' });
        return;
      }
      const r = (res ?? {}) as { added?: number; skipped?: number; batch?: string | null; total_value?: number };
      setStaged(null);
      setFilt('new');
      setDen('all');
      setMsg({
        text: r.added
          ? `✓ ${r.batch} saved — ${r.added} cards · ${money(r.total_value ?? 0)} live${r.skipped ? ` · ${r.skipped} skipped` : ''}`
          : `Nothing added — ${r.skipped ?? 0} already in the library.`,
        tone: r.added ? 'ok' : 'warn',
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function reveal(id: string) {
    const { data: code } = await supabase.rpc('dd_cards_reveal', { p_id: id });
    if (code) setRevealed((m) => ({ ...m, [id]: String(code) }));
  }

  const stagedValue = staged ? staged.rows.reduce((a, c) => a + c.value, 0) : 0;
  const stagedBy = useMemo(() => {
    const by: Record<number, number> = {};
    staged?.rows.forEach((c) => (by[c.value] = (by[c.value] || 0) + 1));
    return by;
  }, [staged]);

  return (
    <>
      <PageHead title="Funding" hint="Gift-card library. Load cards in bulk; the allocator redeems them onto accounts as orders need them." />
      <ErrorNote message={error} />

      <section aria-label="Funding totals" className="mb-4 flex flex-wrap gap-3">
        <Tile label="New Balance" value={dollars(s.new_balance)} hint={`${s.new_count} Cards`} tone="accent" />
        <Tile label="Assigned Balance" value={money(s.assigned_balance)} hint={`${s.assigned_accounts} Accounts`} />
        <Tile label="Spend" value={dollars(s.spend)} tone="good" />
        <Tile label="Loss" value={money(s.loss)} hint={`${s.loss_accounts} lost accounts`} tone="bad" />
      </section>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
          hidden
          onChange={onFile}
        />
        <button className={btnAccent} onClick={() => fileRef.current?.click()}>⬆ Import CSV / Excel</button>
        <button className="font-mono text-[12px] text-muted underline underline-offset-4" onClick={() => review(SAMPLE)}>
          load a sample export
        </button>
        {msg ? <span className={`font-mono text-[12px] ${msg.tone === 'ok' ? 'text-good' : 'text-warn'}`}>{msg.text}</span> : null}
      </div>

      {staged ? (
        <div className="mb-4">
          <Card title={`review import — confirm before it goes live`}>
            <div className="flex flex-wrap gap-5 border-b border-line px-4 py-3 font-mono text-[12px] text-soft sm:px-5">
              <span>
                <b className="text-fg">{staged.rows.length}</b> cards
              </span>
              <span>
                <b className="text-fg">{money(stagedValue)}</b> total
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
                      <td className={`${td} font-mono font-semibold`}>{money(c.value)}</td>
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
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3 sm:px-5">
              <button className={btnAccent} onClick={save} disabled={busy}>
                {busy ? 'Saving…' : '✓ Save to library'}
              </button>
              <button className={btn} onClick={() => setStaged(null)} disabled={busy}>
                Cancel
              </button>
              <span className="font-mono text-[11px] text-muted">imported as New · stamped with batch, date &amp; amount</span>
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
                className={`rounded-full border px-2.5 py-1 font-mono text-[11px] ${filt === f ? 'border-soft bg-soft text-ink' : 'border-line bg-chip text-muted'}`}
              >
                {f}
              </button>
            ))}
            <span className="w-1" />
            {DENFILTERS.map((d) => (
              <button
                key={d}
                onClick={() => setDen(d)}
                className={`rounded-full border px-2 py-1 font-mono text-[11px] ${den === d ? 'border-soft bg-soft text-ink' : 'border-line bg-chip text-muted'}`}
              >
                {d === 'all' ? 'all $' : `$${d}`}
              </button>
            ))}
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-line">
                <th className={th}>Code</th>
                <th className={th}>Face</th>
                <th className={th}>Status</th>
                <th className={th}>On account</th>
                <th className={th}>Remaining</th>
                <th className={th}>Batch</th>
                <th className={th}>Loaded</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td className={`${td} py-10 text-center font-mono text-muted`} colSpan={7}>
                    {data.cards.length ? 'no cards match' : 'no cards yet — import a CSV to get started'}
                  </td>
                </tr>
              ) : (
                rows.slice(0, 300).map((c) => (
                  <tr key={c.id} className="border-b border-divider last:border-b-0 hover:bg-raised/50">
                    <td className={`${td} font-mono text-soft`}>
                      {revealed[c.id] ?? c.code_mask}
                      {revealed[c.id] ? null : (
                        <button className="ml-2 rounded border border-edge px-1.5 text-[10px] text-muted" onClick={() => reveal(c.id)}>
                          reveal
                        </button>
                      )}
                    </td>
                    <td className={`${td} font-mono font-semibold`}>${c.face_value}</td>
                    <td className={td}>
                      <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${PILL[c.status]}`}>{c.status}</span>
                    </td>
                    <td className={`${td} font-mono text-muted`}>{c.account_label ?? '—'}</td>
                    <td className={`${td} font-mono`}>
                      {c.status === 'new' ? (
                        <span className="text-muted">{bal(c.face_value)}</span>
                      ) : c.status === 'used' ? (
                        <span className="text-muted">{bal(0)}</span>
                      ) : c.status === 'lost' ? (
                        <span className="font-semibold text-bad">{bal(c.remaining)}</span>
                      ) : (
                        <span className="font-semibold text-accent">{bal(c.remaining)}</span>
                      )}
                    </td>
                    <td className={`${td} font-mono text-[12px] text-muted`}>{c.batch ?? '—'}</td>
                    <td className={`${td} font-mono text-[12px] text-muted`}>{c.loaded}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between border-t border-line px-4 py-2.5 font-mono text-[11px] text-muted sm:px-5">
          <span>
            {rows.length} card{rows.length === 1 ? '' : 's'}
            {rows.length > 300 ? ' · showing 300' : ''}
          </span>
          <span>newest first</span>
        </div>
      </Card>
    </>
  );
}
