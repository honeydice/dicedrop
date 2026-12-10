'use client';

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { clearHold, createBrowsers, setAllWarmup, removeAccount, setOrdering, setAccountEngine, setAccountStage, setIpGate, setAccountIpGate, setIpTarget, requestIpCheck, setLiveBrowser, getAccountLog, getAccountPassword, getAccountEmailPassword, setAccountPassword, setAccountEmailPassword, getAllAccountLogs, type AllAccessLine, getSnapshot, requestSignin, setWarmup, updateAccount, type AccessLine, type AccountPatch, type Result } from '@/app/(console)/actions';
import { cardLabel, money, timeAgo } from '@/lib/format';
import type { OpsAccount, OpsAccounts, OpsDataUsage } from '@/lib/types';
import { AccessHead, Badge, btn as laneBtn, btnAccent as laneBtnAccent, btnSq as btn, btnAccentSq as btnAccent, Dot, ErrorNote, fieldSq as field, sessionLabel, TONE } from './ui';
import { usePaged } from './Pager';
import { useLive, useNow } from './useLive';
import { AccountModal } from './AccountModal';

type Filter = 'all' | 'ready' | 'attention' | 'paused' | 'unassigned';

function needsAttention(a: OpsAccount): boolean {
  return Boolean(a.hold_reason) || Boolean(a.robot_check_at) || (a.browser_note ?? '').startsWith('NEEDS YOU') || a.status === 'locked' || a.session_state === 'needs_sign_in' || a.session_state === 'verification' || a.session_state === 'locked';
}

function isReady(a: OpsAccount): boolean {
  return (a.status === 'active' || a.status === 'warming') && a.session_state === 'signed_in' && a.box_online === true;
}

/** The one-word state shown on each account row. Green only once the account is truly signed in to Amazon. */
function signIn(a: OpsAccount): { text: string; color: string } {
  if (a.robot_check_at) return { text: 'Identity Check', color: TONE.warn };
  if (a.in_use_elsewhere) return { text: 'open on another computer · worker waiting', color: TONE.warn };
  if (a.browser_state === 'open' && (a.browser_note ?? '').startsWith('NEEDS YOU')) return { text: 'NEEDS YOU · open the live browser', color: TONE.bad };
  if (a.browser_state) return { text: a.browser_state === 'open' ? 'browser open · in use by hand' : 'opening browser', color: 'rgb(var(--accent))' };
  if (a.hold_reason) return { text: 'on hold · verify account', color: TONE.bad };
  if (a.signin_requested_at) return { text: a.signin_note ?? 'signing in', color: 'rgb(var(--accent))' };
  if (a.status === 'paused') return { text: 'paused', color: TONE.muted };
  if (a.status === 'locked' || a.session_state === 'locked') return { text: 'locked', color: TONE.bad };
  if (a.session_state === 'verification') return { text: 'needs verification', color: TONE.warn };
  if (a.session_state === 'needs_sign_in') return { text: 'sign-in needed', color: TONE.warn };
  if (!a.box_id) return { text: 'no vps', color: TONE.muted };
  if (a.box_online !== true) return { text: 'vps offline', color: TONE.bad };
  if ((a.stage ?? 'live') === 'warmup' && a.session_state === 'signed_in') return { text: 'warm-up · browsing', color: 'rgb(var(--accent))' };
  if (isWarming(a)) return { text: 'warming up', color: 'rgb(var(--accent))' };
  if (a.session_state === 'signed_in') return { text: 'signed in', color: TONE.good };
  return { text: 'not signed in yet', color: TONE.muted };
}

function isWarming(a: OpsAccount): boolean {
  return Boolean(a.warmup_until && new Date(a.warmup_until).getTime() > Date.now());
}

function warmupLeft(a: OpsAccount): string {
  if (!isWarming(a)) return 'off';
  const hours = Math.max(1, Math.round((new Date(a.warmup_until as string).getTime() - Date.now()) / 3600000));
  const left = hours >= 24 ? `${Math.round(hours / 24)}d left` : `${hours}h left`;
  return `${left} · ${a.warmup_sessions ?? 0} session${(a.warmup_sessions ?? 0) === 1 ? '' : 's'}`;
}

/** Whole days an account has been in warm-up (from its creation date). Null unless it's a warm-up account. */
function daysWarming(a: OpsAccount): number | null {
  if ((a.stage ?? 'live') !== 'warmup' || !a.warmup_started_at) return null;
  const ms = Date.now() - new Date(a.warmup_started_at).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 86400000);
}

/** Warm-up lane summary: how many sessions it has done and when the next one is due. */
function warmSummary(a: OpsAccount): string {
  if ((a.stage ?? 'live') !== 'warmup') return warmupLeft(a);
  const n = a.warmup_sessions ?? 0;
  const next = a.warmup_next_at ? new Date(a.warmup_next_at) : null;
  const when = !next ? 'scheduling' : next.getTime() <= Date.now() ? 'due now' : `next ${next.toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  return `${n} session${n === 1 ? '' : 's'} · ${when}${googleWarmth(a)}`;
}

/** Google warmth tag for the row: Google is the strict gate, so a clean search = a warm, real-looking browser. */
function googleWarmth(a: OpsAccount): string {
  if (a.warm_google === 'clean') {
    const s = a.warm_google_streak ?? 0;
    return s >= 3 ? ` · Google ✓ warm (${s})` : ' · Google ✓';
  }
  if (a.warm_google === 'captcha') return ' · Google captcha (cold)';
  return '';
}

/** One-line summary of the account's last IP-gate check. */
function ipSummary(a: OpsAccount): string {
  if (a.ip_check_requested_at) return 'checking…';
  const l = a.ip_last as (OpsAccount['ip_last'] & { error?: string }) | null | undefined;
  if (l && l.error && !l.ip) return `couldn't check: ${l.error}`;
  if (!l || !l.ip) {
    if (a.ip_home_carrier || a.ip_home_region) return `home: ${[a.ip_home_carrier, a.ip_home_region].filter(Boolean).join(', ')}`;
    return 'not checked yet';
  }
  const verdict = l.pass ? '✓ clean' : '✗ flagged';
  const mob = l.is_mobile ? 'mobile' : 'non-mobile';
  const tr = l.tried && l.tried > 1 ? ` · ${l.tried} tries` : '';
  return `${l.ip} · ${l.carrier || '?'} · ${mob} · ${verdict}${tr}`;
}

function tone(a: OpsAccount): string {
  if (needsAttention(a)) return a.status === 'locked' || a.session_state === 'locked' ? TONE.bad : TONE.warn;
  if (a.status === 'paused') return TONE.muted;
  if (isReady(a)) return TONE.good;
  return TONE.muted;
}


/** One titled block inside an expanded account. */
function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 border border-line bg-panel">
      <div className="border-b border-edge bg-raised px-3 py-2 font-mono text-[11px] font-bold uppercase tracking-wider text-muted">{title}</div>
      <div className="px-3 py-3">{children}</div>
    </section>
  );
}

function Rows({ items }: { items: [string, string][] }) {
  return (
    <dl className="divide-y divide-divider border-y border-divider font-mono text-[13px]">
      {items.map(([k, v]) => (
        <div key={k} className="flex items-baseline justify-between gap-4 px-2.5 py-2 even:bg-ink/40">
          <dt className="shrink-0 text-[11px] font-bold uppercase tracking-wide text-muted">{k}</dt>
          <dd className="min-w-0 truncate text-right text-fg" title={v}>
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// Datasheet classes copied verbatim from the Funding gift-card grid so Accounts matches it exactly.
const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 py-2 border-b border-line border-r border-divider text-[12px] align-middle whitespace-nowrap';

function fmtBytes(n: number): string {
  const b = Number(n) || 0;
  if (b >= 1e9) return (b / 1e9).toFixed(b >= 1e10 ? 0 : 1) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(b >= 1e7 ? 0 : 1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(0) + ' KB';
  return b + ' B';
}

export function AccountsView({ initial, initialError, dataUsage }: { initial: OpsAccounts; initialError: string; dataUsage?: OpsDataUsage | null }) {
  const { data, error, setError, refresh } = useLive<OpsAccounts>('dd_ops_accounts', undefined, initial, initialError);
  const now = useNow();
  // The lanes: live (order-eligible, the default), warm-up (browse-only), and archived (Trash — inert).
  const [view, setView] = useState<'live' | 'warmup' | 'archived'>('live');
  const [filter, setFilter] = useState<Filter>('all');
  // Per-account detail panels stay collapsed by default; several can be open at once.
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  // Accounts are grouped into one folder per supplier; the main folder is open by default.
  const [folder, setFolder] = useState('amazon');
  // The live-activity panel (warm-up page) sits below the folders and starts minimized.
  const [liveOpen, setLiveOpen] = useState(false);
  // The account-performance panel (Active accounts page) sits below the folders and starts minimized.
  const [statsOpen, setStatsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editId, setEditId] = useState('');
  const [shot, setShot] = useState<{ label: string; taken_at: string; note: string | null; image: string } | null>(null);
  const [copied, setCopied] = useState('');
  const [logs, setLogs] = useState<{ id: string; lines: AccessLine[] | null } | null>(null);
  const [pw, setPw] = useState<{ id: string; value: string; copied: boolean } | null>(null);
  const [epw, setEpw] = useState<{ id: string; value: string; copied: boolean } | null>(null);
  const amzPwRef = useRef<Record<string, HTMLInputElement | null>>({});
  const emailPwRef = useRef<Record<string, HTMLInputElement | null>>({});
  const [allLogs, setAllLogs] = useState<{ reason: string; lines: AllAccessLine[] | null } | null>(null);
  const loadAllLogs = async (reason: string) => {
    setAllLogs({ reason, lines: null });
    const lines = await getAllAccountLogs(reason);
    setAllLogs({ reason, lines: lines ?? [] });
  };
  // Create browsers (Warm up tab): bulk-mint AA### Multilogin profiles and queue them for warm-up.
  const [createCount, setCreateCount] = useState(10);
  const [createCarrier, setCreateCarrier] = useState('random');
  const [createSupplier, setCreateSupplier] = useState('amazon');
  const [createCountry, setCreateCountry] = useState('us');
  const [showBrowser, setShowBrowser] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createMsg, setCreateMsg] = useState('');
  const createBatch = async () => {
    setCreating(true);
    setError('');
    setCreateMsg('');
    try {
      const r = await createBrowsers(createCount, { supplier: createSupplier, country: createCountry, ...(createCountry === 'us' && createCarrier !== 'random' ? { carrier: createCarrier } : {}) });
      if (!r.ok) setError(r.error);
      else setCreateMsg(r.note || 'Created.');
      await refresh();
    } catch {
      setError('That did not go through. Try again.');
    } finally {
      setCreating(false);
    }
  };
  const warmAll = async () => {
    setCreating(true);
    setError('');
    setCreateMsg('');
    try {
      const r = await setAllWarmup();
      if (!r.ok) setError(r.error);
      else setCreateMsg(r.note || 'Warming all.');
      await refresh();
    } catch {
      setError('That did not go through. Try again.');
    } finally {
      setCreating(false);
    }
  };
  const [syncing, setSyncing] = useState(false);
  const syncNow = async () => {
    setSyncing(true);
    try {
      await refresh();
    } finally {
      setTimeout(() => setSyncing(false), 400);
    }
  };

  // Two-step codes rotate every 30 seconds. Count down locally and fetch fresh codes the moment they turn over.
  const fetchedAt = useRef(Date.now());
  const [left, setLeft] = useState(data.totp_expires_in ?? 30);
  useEffect(() => {
    fetchedAt.current = Date.now();
    setLeft(data.totp_expires_in ?? 30);
  }, [data]);
  useEffect(() => {
    const tick = setInterval(() => {
      const remaining = (data.totp_expires_in ?? 30) - Math.floor((Date.now() - fetchedAt.current) / 1000);
      setLeft(Math.max(0, remaining));
      if (remaining <= 0 && Date.now() - fetchedAt.current < 40000) void refresh();
    }, 1000);
    return () => clearInterval(tick);
  }, [data.totp_expires_in, refresh]);

  const copyCode = async (a: OpsAccount) => {
    if (!a.totp_code) return;
    try {
      await navigator.clipboard.writeText(a.totp_code);
      setCopied(a.id);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      // Clipboard is unavailable; the code is still on screen to type by hand.
    }
  };

  const run = async (work: () => Promise<Result>): Promise<boolean> => {
    setBusy(true);
    setError('');
    try {
      const result = await work();
      if (!result.ok) setError(result.error);
      await refresh();
      return result.ok;
    } catch {
      setError('That did not go through. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const patch = (id: string, p: AccountPatch) => run(() => updateAccount(id, p));

  const counts = useMemo(
    () => ({
      all: data.accounts.length,
      ready: data.accounts.filter(isReady).length,
      attention: data.accounts.filter(needsAttention).length,
      paused: data.accounts.filter((a) => a.status === 'paused').length,
      unassigned: data.accounts.filter((a) => !a.box_id).length,
    }),
    [data.accounts],
  );

  const suppliers = Array.from(new Set(['amazon', ...data.accounts.map((a) => a.supplier || 'amazon')])).sort();
  const liveCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'live').length;
  const warmupCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'warmup').length;
  const archivedCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'archived').length;
  const rows = data.accounts.filter((a) => {
    if ((a.stage ?? 'live') !== view) return false;
    if ((a.supplier || 'amazon') !== folder) return false;
    if (filter === 'ready') return isReady(a);
    if (filter === 'attention') return needsAttention(a);
    if (filter === 'paused') return a.status === 'paused';
    if (filter === 'unassigned') return !a.box_id;
    return true;
  });

  const { shown, pager } = usePaged(rows, `${view}:${folder}:${filter}`);
  const ordersToday = data.accounts.reduce((sum, a) => sum + Number(a.orders_today), 0);
  const capacity = data.accounts.filter((a) => a.status === 'active' || a.status === 'warming').reduce((sum, a) => sum + Number(a.daily_order_cap), 0);

  return (
    <>
      <AccessHead
        title="Accounts"
        meta={`${counts.ready} of ${counts.all} ready`}
        stats={[
          { label: 'Ready', value: `${counts.ready} / ${counts.all}`, tone: counts.ready > 0 ? 'good' : undefined },
          { label: 'Need attention', value: String(counts.attention), tone: counts.attention > 0 ? 'bad' : undefined },
          { label: 'Orders today', value: `${ordersToday} / ${capacity}` },
        ]}
      >
        <div className="flex items-center gap-2">
          <button type="button" className={btn} onClick={() => setShowBrowser(true)}>
            Add Browser
          </button>
          <button type="button" className={btnAccent} onClick={() => setAdding(true)}>
            Add account
          </button>
        </div>
      </AccessHead>
      <ErrorNote message={error} />

      {adding || editId ? (
        <AccountModal
          key={editId || 'new'}
          account={data.accounts.find((x) => x.id === editId) ?? null}
          data={data}
          defaultStage={view === 'warmup' ? 'warmup' : 'live'}
          onClose={() => {
            setAdding(false);
            setEditId('');
          }}
          onSaved={() => {
            setAdding(false);
            setEditId('');
            void refresh();
          }}
        />
      ) : null}

      {showBrowser ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:p-10" onMouseDown={(e) => e.target === e.currentTarget && setShowBrowser(false)}>
          <div role="dialog" aria-modal="true" aria-label="Add browsers" className="w-full max-w-2xl overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex items-center justify-between gap-3 border-b border-line bg-raised px-5 py-3">
              <div className="font-mono text-[13px] text-fg">Add browsers</div>
              <button type="button" className="min-h-[44px] bg-transparent px-2 font-mono text-[13px] text-muted hover:text-fg" onClick={() => setShowBrowser(false)}>close</button>
            </div>
            <div className="p-5">
              <div className="flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-xs text-muted">store</span>
                  <select value={createSupplier} onChange={(e) => setCreateSupplier(e.target.value)} className={`${field} w-36`}>
                    <option value="amazon">Amazon</option>
                    <option value="walmart">Walmart</option>
                    <option value="homedepot">Home Depot</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-xs text-muted">country</span>
                  <select value={createCountry} onChange={(e) => setCreateCountry(e.target.value)} className={`${field} w-36`}>
                    <option value="us">United States</option>
                    <option value="il">Israel</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-mono text-xs text-muted">how many</span>
                  <input type="number" min={1} max={50} value={createCount} onChange={(e) => setCreateCount(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} className={`${field} w-24`} />
                </label>
                {createCountry === 'us' ? (
                  <label className="flex flex-col gap-1">
                    <span className="font-mono text-xs text-muted">carrier</span>
                    <select value={createCarrier} onChange={(e) => setCreateCarrier(e.target.value)} className={`${field} w-44`}>
                      <option value="random">Random (recommended)</option>
                      <option value="verizon_g_home">Verizon</option>
                      <option value="t_mobile_usa">T-Mobile</option>
                    </select>
                  </label>
                ) : null}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button type="button" className={btnAccent} disabled={creating} onClick={() => void createBatch()}>
                  {creating ? 'creating…' : `Create ${createCount} browser${createCount === 1 ? '' : 's'}`}
                </button>
                <button type="button" className={btn} disabled={creating} onClick={() => void warmAll()}>
                  Warm up all
                </button>
              </div>
              {createMsg ? <p className="mt-3 text-[13px]" style={{ color: 'rgb(var(--accent))' }}>{createMsg}</p> : null}
            </div>
          </div>
        </div>
      ) : null}

      {shot ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:p-10" onMouseDown={(e) => e.target === e.currentTarget && setShot(null)}>
          <div role="dialog" aria-modal="true" aria-label={`Last screenshot for ${shot.label}`} className="w-full max-w-5xl overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex items-center justify-between gap-3 border-b border-line bg-raised px-5 py-3">
              <div className="font-mono text-[13px] text-muted">
                screenshot · {shot.label} · {new Date(shot.taken_at).toLocaleString()}
                {shot.note ? ` · ${shot.note}` : ''}
              </div>
              <button type="button" className="min-h-[44px] bg-transparent px-2 font-mono text-[13px] text-muted hover:text-fg" onClick={() => setShot(null)}>
                close
              </button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`data:image/jpeg;base64,${shot.image}`} alt={`What the worker saw on ${shot.label}`} className="block w-full" />
          </div>
        </div>
      ) : null}

      <div role="tablist" aria-label="Account lane" className="mb-5 flex gap-2">
        {([['live', 'Active accounts', liveCount], ['warmup', 'Warm up', warmupCount], ['archived', 'Trash', archivedCount]] as [typeof view, string, number][]).map(([v, label, n]) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={view === v}
            onClick={() => { setView(v); setFilter('all'); setOpen(new Set()); }}
            className={`${view === v ? laneBtnAccent : laneBtn} gap-2`}
          >
            {label}
            <span className="rounded-full px-[7px] py-0.5 font-mono text-xs" style={view === v ? { background: 'rgba(255,255,255,.22)', color: 'rgb(var(--onaccent))' } : { background: 'var(--chip)', color: 'rgb(var(--muted))' }}>{n}</span>
          </button>
        ))}
      </div>

      {view === 'warmup' && dataUsage ? (
        <div className="mb-5 border border-line bg-panel p-4">
          <div className="mb-3 font-mono text-xs text-muted">proxy data used</div>
          <div className="grid grid-cols-3 gap-3 font-mono">
            <div>
              <div className="text-lg font-semibold text-fg">{fmtBytes(dataUsage.today_bytes)}</div>
              <div className="text-xs text-muted">today</div>
            </div>
            <div>
              <div className="text-lg font-semibold text-fg">{fmtBytes(dataUsage.month_bytes)}</div>
              <div className="text-xs text-muted">this month</div>
            </div>
            <div>
              <div className="text-lg font-semibold text-fg">{fmtBytes(dataUsage.total_bytes)}</div>
              <div className="text-xs text-muted">all time</div>
            </div>
          </div>
          {dataUsage.daily.length > 0 ? (
            <div className="mt-3 flex items-end gap-1 border-t border-line pt-3" style={{ height: 44 }}>
              {(() => {
                const max = Math.max(...dataUsage.daily.map((d) => d.bytes), 1);
                return dataUsage.daily.map((d) => (
                  <div
                    key={d.day}
                    title={`${d.day}: ${fmtBytes(d.bytes)}`}
                    className="flex-1 rounded-sm"
                    style={{ height: `${Math.max(3, (d.bytes / max) * 36)}px`, background: 'rgb(var(--accent))', opacity: 0.55 }}
                  />
                ));
              })()}
            </div>
          ) : null}
        </div>
      ) : null}
      {view === 'archived' ? (
        <p className="mb-4 text-[13px] text-muted">
          Trashed accounts do nothing — no orders, no warm-up, no checks. They stay here in case you need their details or history. Restore one to a lane, or remove it for good.
        </p>
      ) : null}

      <div role="tablist" aria-label="Account filter" className="-mx-3 mb-4 flex gap-1 overflow-x-auto border-b border-line px-3 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
        {(['all', 'ready', 'attention', 'paused', 'unassigned'] as Filter[]).map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            onClick={() => setFilter(f)}
            className="-mb-px inline-flex min-h-[44px] shrink-0 items-center gap-2 border-b-2 bg-transparent px-3 text-sm font-medium capitalize sm:px-3.5"
            style={{ borderBottomColor: filter === f ? 'rgb(var(--accent))' : 'transparent', color: filter === f ? 'rgb(var(--strong))' : 'rgb(var(--muted))' }}
          >
            {f === 'attention' ? 'Needs attention' : f}
            <span className="rounded-full bg-chip px-[7px] py-0.5 font-mono text-xs text-soft">{counts[f]}</span>
          </button>
        ))}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button type="button" className={btn} aria-expanded={allLogs !== null} onClick={() => (allLogs ? setAllLogs(null) : void loadAllLogs(''))}>
          {allLogs ? 'Hide activity log' : 'Activity log'}
        </button>
        {allLogs
          ? [
              ['', 'All'],
              ['warm-up', 'Warm-ups'],
              ['sign-in', 'Sign-ins'],
              ['order check', 'Order checks'],
              ['place order', 'Orders'],
            ].map(([value, label]) => (
              <button
                key={label}
                type="button"
                className={btn}
                style={allLogs.reason === value ? { borderColor: 'rgb(var(--accent))', color: 'rgb(var(--accent))' } : undefined}
                onClick={() => void loadAllLogs(value)}
              >
                {label}
              </button>
            ))
          : null}
      </div>
      {allLogs ? (
        <div className="mb-4 max-h-[420px] overflow-auto border border-divider font-mono text-xs">
          {allLogs.lines === null ? (
            <div className="px-3 py-2.5 text-muted">loading</div>
          ) : allLogs.lines.length === 0 ? (
            <div className="px-3 py-2.5 text-muted">nothing logged yet</div>
          ) : (
            allLogs.lines.map((l, i) => (
              <div key={l.at + i} className="flex flex-wrap items-start gap-x-3 gap-y-0.5 border-b border-divider px-3 py-1.5 last:border-b-0">
                <span className="mt-[5px] h-2 w-2 shrink-0 rounded-full" style={{ background: l.ok ? '#4ade80' : '#dc2626' }} />
                <span className="w-[150px] shrink-0 text-muted">
                  {new Date(l.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                </span>
                <span className="w-[70px] shrink-0 font-semibold text-fg">{l.account}</span>
                <span className="w-[170px] shrink-0 truncate text-fg" title={l.reason}>
                  {l.reason}
                </span>
                <span className="min-w-0 flex-1 break-words text-soft">
                  {l.result}
                  {l.seconds != null ? ` · ${l.seconds}s` : ''}
                  {l.exit_ip ? ` · ${l.exit_ip}` : ''}
                </span>
              </div>
            ))
          )}
        </div>
      ) : null}

      <section className="border border-line bg-panel">
        <div className="flex items-center justify-between gap-3 border-b border-edge bg-raised px-3 py-2">
          <span className="font-mono text-[12px] text-muted">{`GET /accounts${folder ? `/${folder}` : ''}${filter === 'all' ? '' : `?filter=${filter}`}`}</span>
          <Badge>{folder ? rows.length : data.accounts.filter((a) => (a.stage ?? 'live') === view).length}</Badge>
        </div>
        {suppliers.map((s) => {
          // Count only accounts in THIS tab's category (live / warmup / archived), not every stage.
          const inFolder = data.accounts.filter((a) => (a.supplier || 'amazon') === s && (a.stage ?? 'live') === view);
          const online = inFolder.filter(isReady).length;
          const isFolderOpen = folder === s;
          if (inFolder.length === 0) return null;  // hide folders with nothing in this tab
          return (
            <div key={s} className="border-b border-divider last:border-b-0">
              <button
                type="button"
                aria-expanded={isFolderOpen}
                onClick={() => setFolder(isFolderOpen ? '' : s)}
                className="flex min-h-[44px] w-full items-center gap-3 bg-transparent px-5 text-left hover:bg-raised/60"
              >
                <span aria-hidden="true" className="w-3 font-mono text-[13px] text-muted">
                  {isFolderOpen ? '▾' : '▸'}
                </span>
                <span className="font-mono text-[13px] font-medium text-fg">{s}/</span>
                <span className="font-mono text-xs text-muted">
                  {inFolder.length} account{inFolder.length === 1 ? '' : 's'} · {online} signed in
                </span>
              </button>
              {isFolderOpen ? (
                <>
                <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
                  <table className="w-full min-w-[960px] border-separate border-spacing-0">
                    <thead>
                      <tr>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Account</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Box</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Email</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Today</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Code</span></th>
                      </tr>
                    </thead>
                    <tbody>
        {shown.map((a) => {
          const isOpen = open.has(a.id);
          const full = Number(a.orders_today) >= Number(a.daily_order_cap);
          const st = signIn(a);
          const toggle = () => setOpen((prev) => { const n = new Set(prev); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; });
          return (
            <Fragment key={a.id}>
              <tr className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised" onClick={toggle}>
                {/* Account */}
                <td className={DS_TD}>
                  <span className="flex items-center gap-2">
                    <span aria-hidden="true" className="w-3 shrink-0 font-mono text-[11px] text-muted">{isOpen ? '▾' : '▸'}</span>
                    <Dot color={st.color} />
                    <span className="shrink-0 font-mono text-[13px] font-medium text-fg">{a.label}</span>
                    <span
                      className="shrink-0 rounded px-1.5 py-px font-mono text-[10px] font-semibold"
                      style={a.country === 'il'
                        ? { background: 'rgba(37,99,235,0.20)', color: 'rgb(96,165,250)' }
                        : { background: 'rgba(96,165,250,0.12)', color: 'rgb(147,197,253)' }}
                    >
                      {a.country === 'il' ? 'ISRAEL' : 'US'}
                    </span>
                    {(() => {
                      const d = daysWarming(a);
                      if (d === null) return null;
                      return (
                        <span
                          className="hidden shrink-0 rounded px-1.5 py-px font-mono text-[10px] font-semibold lg:inline"
                          style={{ background: 'rgba(52,211,153,0.14)', color: 'rgb(52,211,153)' }}
                          title={a.warmup_started_at ? `Warming since ${new Date(a.warmup_started_at).toLocaleDateString()}` : undefined}
                        >
                          {d >= 1 ? `${d} Day${d === 1 ? '' : 's'} Warming` : 'Warming · Day 1'}
                        </span>
                      );
                    })()}
                    {a.non_prime ? (
                      <span
                        className="shrink-0 rounded px-1.5 py-px font-mono text-[10px] font-semibold"
                        style={{ background: 'rgba(250,204,21,0.14)', color: 'rgb(250,204,21)' }}
                        title="Non-Prime account — only orders with a base cost of $35+ are sent to it"
                      >
                        Non-Prime
                      </span>
                    ) : null}
                  </span>
                </td>
                {/* Status */}
                <td className={DS_TD}>
                  <span className="font-mono text-[12px]" style={{ color: st.color }} title={st.text}>
                    {st.text}{a.current_order ? ` · placing ${a.current_order}` : ''}
                  </span>
                </td>
                {/* Box */}
                <td className={DS_TD}>
                  <span className="font-mono text-[12px] text-muted">{[a.box_name ?? 'no vps', a.engine === 'multilogin' ? 'Multilogin' : 'Kameleo'].join(' · ')}</span>
                  {a.ordering_enabled === false ? <span className="ml-2 font-mono text-[12px]" style={{ color: TONE.warn }}>ordering off</span> : null}
                </td>
                {/* Email */}
                <td className={DS_TD}>
                  <span className="font-mono text-[12px] text-muted" title={a.login_email ?? ''}>{a.login_email ?? '—'}</span>
                </td>
                {/* Today */}
                <td className={`${DS_TD} text-right`} style={{ color: full ? TONE.warn : undefined }}>
                  {a.orders_today} / {a.daily_order_cap}
                </td>
                {/* Code / actions */}
                <td className={`${DS_TD} text-right`} onClick={(e) => e.stopPropagation()}>
                  <span className="inline-flex items-center justify-end gap-1.5">
                  {a.totp_enabled ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void copyCode(a)}
                        aria-label={`Copy the two-step code for ${a.label}`}
                        title="Click to copy"
                        className="relative h-8 w-[92px] shrink-0 overflow-hidden whitespace-nowrap border border-edge bg-raised px-2 text-center font-mono text-[13px] tracking-[0.06em] text-fg hover:border-accent"
                      >
                        {copied === a.id ? 'copied' : a.totp_code ? `${a.totp_code.slice(0, 3)} ${a.totp_code.slice(3)}` : '--- ---'}
                        <span
                          aria-hidden="true"
                          className="absolute bottom-0 left-0 h-[2px] transition-[width] duration-1000 ease-linear"
                          style={{ width: `${(left / 30) * 100}%`, background: left <= 5 ? TONE.warn : TONE.good }}
                        />
                      </button>
                      <span className="w-7 shrink-0 text-right font-mono text-[11px]" style={{ color: left <= 5 ? TONE.warn : 'rgb(var(--muted))' }}>
                        {left}s
                      </span>
                      <button
                        type="button"
                        aria-label="Refresh the code"
                        title="Refresh"
                        disabled={syncing}
                        onClick={() => void syncNow()}
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center border border-edge bg-raised text-[13px] text-muted hover:text-fg disabled:opacity-40"
                      >
                        <span aria-hidden="true" className={syncing ? 'animate-spin' : ''}>
                          ↻
                        </span>
                      </button>
                    </>
                  ) : (
                    <button type="button" className="h-8 border border-edge bg-raised px-2.5 font-mono text-xs text-muted hover:text-fg" onClick={(e) => { e.stopPropagation(); setEditId(a.id); }}>
                      add code key
                    </button>
                  )}
                  </span>
                </td>
              </tr>

              {isOpen ? (
                <tr>
                  <td colSpan={6} className="border-b border-line bg-raised/30 p-0">
                <div className="px-3 py-4 sm:px-6 sm:py-5">
                  {/* One row of controls: the ordering switch, one Actions menu, and the live browser link when it is open. */}
                  <div className="mb-4 flex flex-wrap items-center gap-2.5">
                    {(a.stage ?? 'live') === 'archived' ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          className={btnAccent}
                          onClick={() => { if (window.confirm(`Restore ${a.label} to live? It becomes eligible for orders again.`)) void run(() => setAccountStage(a.id, 'live')); }}
                        >
                          Restore to live
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          className={btn}
                          onClick={() => void run(() => setAccountStage(a.id, 'warmup'))}
                        >
                          Restore to warm up
                        </button>
                      </>
                    ) : (a.stage ?? 'live') === 'warmup' ? (
                      <button
                        type="button"
                        disabled={busy}
                        className={btnAccent}
                        onClick={() => { if (window.confirm(`Move ${a.label} to live? It becomes eligible for orders and moves to the Active accounts tab.`)) void run(() => setAccountStage(a.id, 'live')); }}
                      >
                        Move to live →
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-muted">ordering</span>
                        <div className="inline-flex overflow-hidden border border-edge" role="group" aria-label={`Ordering for ${a.label}`}>
                          <button
                            type="button"
                            disabled={busy || a.ordering_enabled !== false}
                            className="px-3.5 py-1.5 font-mono text-[12px] font-semibold disabled:cursor-default"
                            style={a.ordering_enabled !== false ? { background: 'rgba(52,211,153,0.18)', color: 'rgb(52,211,153)' } : { color: 'rgb(var(--muted))' }}
                            onClick={() => void run(() => setOrdering(a.id, true))}
                          >
                            ON
                          </button>
                          <button
                            type="button"
                            disabled={busy || a.ordering_enabled === false}
                            className="border-l border-edge px-3.5 py-1.5 font-mono text-[12px] font-semibold disabled:cursor-default"
                            style={a.ordering_enabled === false ? { background: 'rgba(250,204,21,0.18)', color: 'rgb(250,204,21)' } : { color: 'rgb(var(--muted))' }}
                            onClick={() => void run(() => setOrdering(a.id, false))}
                          >
                            OFF
                          </button>
                        </div>
                        {a.ordering_enabled === false ? <span className="font-mono text-[11px] text-muted">checks only</span> : null}
                      </div>
                    )}
                    <select
                      aria-label={`Actions for ${a.label}`}
                      disabled={busy}
                      className={`${btnAccent} max-w-[230px]`}
                      value=""
                      onChange={async (e) => {
                        const choice = e.target.value;
                        e.target.value = '';
                        if (choice === 'edit') setEditId(a.id);
                        else if (choice === 'signin') void run(() => requestSignin(a.id));
                        else if (choice === 'browser') void run(() => setLiveBrowser(a.id, !a.browser_state));
                        else if (choice === 'pause') void patch(a.id, { status: a.status === 'paused' ? 'active' : 'paused' });
                        else if (choice === 'hold') void run(() => clearHold(a.id));
                        else if (choice === 'tolive') void run(() => setAccountStage(a.id, 'live'));
                        else if (choice === 'towarmup') void run(() => setAccountStage(a.id, 'warmup'));
                        else if (choice === 'toarchived') { if (window.confirm(`Move ${a.label} to Trash? It stops all activity but is kept so you can restore it.`)) void run(() => setAccountStage(a.id, 'archived')); }
                        else if (choice.startsWith('warm:')) void run(() => setWarmup(a.id, Number(choice.slice(5))));
                        else if (choice === 'kameleo') void run(() => setAccountEngine(a.id, 'kameleo', ''));
                        else if (choice === 'multilogin') {
                          const name = window.prompt('Name of this account\'s profile in Multilogin (exactly as it shows there):', a.mlx_profile ?? a.label);
                          if (name && name.trim()) void run(() => setAccountEngine(a.id, 'multilogin', name.trim()));
                        } else if (choice === 'logs') {
                          if (logs?.id === a.id) return setLogs(null);
                          setLogs({ id: a.id, lines: null });
                          const lines = await getAccountLog(a.id);
                          if (lines) setLogs({ id: a.id, lines });
                          else {
                            setLogs(null);
                            setError('The log could not be loaded. Try again.');
                          }
                        } else if (choice === 'shot') {
                          const result = await getSnapshot(a.id);
                          if (result) setShot({ label: a.label, ...result });
                          else setError('That screenshot could not be loaded. Try again.');
                        } else if (choice === 'pw') {
                          if (pw?.id === a.id) return setPw(null);
                          const value = await getAccountPassword(a.id);
                          if (value) setPw({ id: a.id, value, copied: false });
                          else setError('The password could not be loaded. Try again.');
                        } else if (choice === 'remove') {
                          if (window.confirm(`Remove ${a.label} from DiceDrop? Its saved password, logs and screenshots are deleted. Its orders stay in the Orders list.`)) {
                            void run(() => removeAccount(a.id));
                          }
                        }
                      }}
                    >
                      <option value="">Actions</option>
                      <option value="edit">Edit details</option>
                      <option value="signin" disabled={Boolean(a.signin_requested_at) || a.box_online !== true}>
                        {a.signin_requested_at ? 'Signing in…' : a.session_state === 'signed_in' ? 'Check sign-in' : 'Sign in now'}
                      </option>
                      <option value="browser" disabled={!a.browser_state && a.box_online !== true}>
                        {a.browser_state === 'open' ? 'Close browser' : a.browser_state ? 'Cancel opening the browser' : 'Open browser (use by hand)'}
                      </option>
                      <option value="logs">{logs?.id === a.id ? 'Hide logs' : 'Logs'}</option>
                      {a.snapshot_at ? <option value="shot">Last screenshot</option> : null}
                      {a.password_set ? <option value="pw">{pw?.id === a.id ? 'Hide password' : 'Show password'}</option> : null}
                      <optgroup label={isWarming(a) ? 'Warm-up (on)' : 'Warm-up'}>
                        {[1, 2, 3, 5, 7].map((d) => (
                          <option key={d} value={`warm:${d}`}>
                            Warm up {d} day{d === 1 ? '' : 's'}
                          </option>
                        ))}
                        {isWarming(a) ? <option value="warm:0">Turn warm-up off</option> : null}
                      </optgroup>
                      <optgroup label={a.engine === 'multilogin' ? 'Browser: Multilogin' : 'Browser: Kameleo'}>
                        <option value="multilogin">{a.engine === 'multilogin' ? 'Change Multilogin profile' : 'Switch to Multilogin'}</option>
                      </optgroup>
                      <optgroup label="Account">
                        {(a.stage ?? 'live') === 'archived' ? (
                          <>
                            <option value="tolive">Restore to live</option>
                            <option value="towarmup">Restore to warm up</option>
                          </>
                        ) : (a.stage ?? 'live') === 'warmup' ? (
                          <>
                            <option value="tolive">Move to live (allow orders)</option>
                            <option value="toarchived">Move to Trash</option>
                          </>
                        ) : (
                          <>
                            <option value="towarmup">Move to warm up (browse only)</option>
                            <option value="toarchived">Move to Trash</option>
                          </>
                        )}
                        {a.hold_reason ? <option value="hold">Account verified · clear hold</option> : null}
                        <option value="pause">{a.status === 'paused' ? 'Resume account' : 'Pause account (nothing opens it)'}</option>
                        <option value="remove">Remove account</option>
                      </optgroup>
                    </select>
                    {a.browser_state === 'open' && a.browser_url ? (
                      <a href={a.browser_url} target="_blank" rel="noreferrer" className={btnAccent}>
                        Go to live browser
                      </a>
                    ) : a.browser_state ? (
                      <span className="font-mono text-xs text-muted">opening browser · {a.browser_note ?? ''}</span>
                    ) : null}
                    {a.browser_state === 'open' && (a.browser_note ?? '').startsWith('NEEDS YOU') ? (
                      <span className="text-[13px]" style={{ color: TONE.bad }}>
                        {a.browser_note}
                      </span>
                    ) : null}
                    {a.box_online !== true ? <span className="font-mono text-xs text-muted">vps offline</span> : null}
                  </div>

                  {a.last_error ? (
                    <div className="mb-4 border border-line bg-panel p-3">
                      <div className="mb-1 font-mono text-xs text-muted">last error</div>
                      <div className="whitespace-pre-wrap break-words font-mono text-[13px] text-bad">{a.last_error}</div>
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <Panel title="setup">
                      <Rows
                        items={[
                          ['amazon email', a.login_email ?? 'none'],
                          ['browser', a.engine === 'multilogin' ? `Multilogin · ${a.mlx_profile ?? ''}${a.mlx_found ? '' : ' (not opened yet)'}` : `Kameleo${a.has_profile ? '' : ' (not opened yet)'}`],
                          ['address', a.exit_ip_info ? a.exit_ip_info.replace(/^AS\d+\s+/, '').split(' · ').slice(0, 2).join(' · ') : a.exit_ip ?? (a.engine === 'multilogin' ? 'from the Multilogin profile' : a.proxy_label ?? 'no proxy')],
                          ['card', a.card_bank ? cardLabel(a.card_bank, a.card_last4) : 'none'],
                          ['password · two-step', `${a.password_set ? 'saved' : 'not set'} · ${a.totp_enabled ? 'on' : 'off'}`],
                          ['ip check', ipSummary(a)],
                        ]}
                      />
                      <div className="mt-3 flex items-center gap-3">
                        <Dot color={a.box_id ? (a.box_online ? TONE.good : TONE.bad) : TONE.muted} />
                        <label htmlFor={`bx-${a.id}`} className="font-mono text-xs text-muted">
                          vps
                        </label>
                        <select id={`bx-${a.id}`} value={a.box_id ?? ''} disabled={busy} onChange={(e) => void patch(a.id, { box_id: e.target.value || null })} className={`${field} min-w-0 font-mono`}>
                          <option value="">unassigned</option>
                          {data.boxes.map((b) => {
                            const n = data.accounts.filter((x) => x.box_id === b.id).length;
                            return (
                              <option key={b.id} value={b.id}>
                                {b.name} · {n} account{n === 1 ? '' : 's'}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      <div className="mt-3 flex items-center gap-3">
                        <span className="font-mono text-xs text-muted">ip gate</span>
                        <button type="button" disabled={busy} className={btn}
                          style={a.ip_gate_on ? { borderColor: TONE.good, color: TONE.good } : { borderColor: 'rgb(var(--line))', color: 'rgb(var(--muted))' }}
                          onClick={() => void run(() => setAccountIpGate(a.id, !a.ip_gate_on))}>
                          {a.ip_gate_on ? 'on · checked before open' : 'off'}
                        </button>
                      </div>
                      <div className="mt-3 flex items-center gap-3">
                        <label htmlFor={`ipt-${a.id}`} className="font-mono text-xs text-muted">ip target</label>
                        <input id={`ipt-${a.id}`} type="text" defaultValue={a.ip_target_location ?? ''} placeholder="e.g. California or Rocklin, CA" disabled={busy}
                          className={`${field} min-w-0`}
                          onBlur={(e) => { const v = e.target.value.trim(); if (v !== (a.ip_target_location ?? '')) void run(() => setIpTarget(a.id, v)); }} />
                        <button type="button" disabled={busy || !!a.ip_check_requested_at} className={btn}
                          onClick={() => void run(() => requestIpCheck(a.id))}>
                          {a.ip_check_requested_at ? 'checking…' : 'Check IP'}
                        </button>
                      </div>
                    </Panel>

                    <Panel title="activity">
                      <Rows
                        items={[
                          ['sign-in', `${sessionLabel(a.session_state)}${a.last_seen_at && now ? ` · seen ${timeAgo(a.last_seen_at, now)}` : ''}`],
                          ['ordering', a.ordering_enabled === false ? 'off · order checks only' : isWarming(a) ? 'waiting for warm-up to end' : a.status === 'paused' ? 'paused' : 'on'],
                          ['warm-up', warmSummary(a)],
                          ['waiting to ship', `${a.awaiting_tracking}${a.max_pending_orders ? ` of ${a.max_pending_orders}` : ''}`],
                          ['open issues · all orders', `${a.open_issues} · ${a.orders_total}`],
                          ['spent today', `${money(Number(a.spent_today))}${a.daily_spend_cap ? ` of ${money(Number(a.daily_spend_cap))}` : ''}`],
                        ]}
                      />
                      <div className="mt-3 flex items-center gap-2">
                        <span className="mr-auto font-mono text-xs text-muted">
                          max orders / day <span className="text-soft">· {a.orders_today} placed today</span>
                        </span>
                        <button
                          type="button"
                          aria-label="Lower the daily limit by one"
                          disabled={busy || Number(a.daily_order_cap) <= 1}
                          className="inline-flex h-9 w-9 items-center justify-center border border-edge bg-raised font-mono text-[16px] text-fg disabled:opacity-40"
                          onClick={() => void patch(a.id, { daily_order_cap: Number(a.daily_order_cap) - 1 })}
                        >
                          −
                        </button>
                        <span className="w-8 text-center font-mono text-[15px] text-fg">{a.daily_order_cap}</span>
                        <button
                          type="button"
                          aria-label="Raise the daily limit by one"
                          disabled={busy}
                          className="inline-flex h-9 w-9 items-center justify-center border border-edge bg-raised font-mono text-[16px] text-fg disabled:opacity-40"
                          onClick={() => void patch(a.id, { daily_order_cap: Number(a.daily_order_cap) + 1 })}
                        >
                          +
                        </button>
                      </div>
                    </Panel>
                  </div>

                  <div className="mt-4 border border-line bg-panel">
                    <div className="border-b border-edge bg-raised px-3 py-2 font-mono text-[11px] font-bold uppercase tracking-wider text-muted">passwords</div>
                    <div className="divide-y divide-divider">
                      {/* Amazon password */}
                      <div className="px-3 py-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate font-mono text-[11px] font-bold uppercase tracking-wide text-muted">Amazon{a.login_email ? ` · ${a.login_email}` : ''}</span>
                          <span className="shrink-0 font-mono text-[11px]" style={{ color: a.password_set ? TONE.good : TONE.muted }}>{a.password_set ? 'saved' : 'not set'}</span>
                        </div>
                        {pw?.id === a.id ? (
                          <div className="mb-2 flex flex-wrap items-center gap-2">
                            <code className="min-w-0 flex-1 select-all break-all border border-divider bg-ink px-2 py-1 font-mono text-[13px] text-fg">{pw.value}</code>
                            <button type="button" className={btn} onClick={async () => { try { await navigator.clipboard.writeText(pw.value); setPw({ ...pw, copied: true }); } catch { setError('Copy did not work. Select the text to copy it.'); } }}>{pw.copied ? 'Copied' : 'Copy'}</button>
                            <button type="button" className={btn} onClick={() => setPw(null)}>Hide</button>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-2">
                          {a.password_set && pw?.id !== a.id ? (
                            <button type="button" className={btn} onClick={async () => { const v = await getAccountPassword(a.id); if (v != null) setPw({ id: a.id, value: v, copied: false }); else setError('The password could not be loaded. Try again.'); }}>Show</button>
                          ) : null}
                          <input ref={(el) => { amzPwRef.current[a.id] = el; }} type="text" autoComplete="off" placeholder={a.password_set ? 'new Amazon password' : 'set Amazon password'} className={`${field} min-w-0 flex-1`} />
                          <button type="button" className={btnAccent} disabled={busy} onClick={() => { const el = amzPwRef.current[a.id]; const v = (el?.value ?? '').trim(); if (!v) { setError('Type a password first.'); return; } void run(async () => { const r = await setAccountPassword(a.id, v); if (r.ok && el) el.value = ''; return r; }); }}>Save</button>
                        </div>
                      </div>
                      {/* Email password */}
                      <div className="px-3 py-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-bold uppercase tracking-wide text-muted">Email</span>
                          <span className="shrink-0 font-mono text-[11px]" style={{ color: a.email_password_set ? TONE.good : TONE.muted }}>{a.email_password_set ? 'saved' : 'not set'}</span>
                        </div>
                        {epw?.id === a.id ? (
                          <div className="mb-2 flex flex-wrap items-center gap-2">
                            <code className="min-w-0 flex-1 select-all break-all border border-divider bg-ink px-2 py-1 font-mono text-[13px] text-fg">{epw.value}</code>
                            <button type="button" className={btn} onClick={async () => { try { await navigator.clipboard.writeText(epw.value); setEpw({ ...epw, copied: true }); } catch { setError('Copy did not work. Select the text to copy it.'); } }}>{epw.copied ? 'Copied' : 'Copy'}</button>
                            <button type="button" className={btn} onClick={() => setEpw(null)}>Hide</button>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-2">
                          {a.email_password_set && epw?.id !== a.id ? (
                            <button type="button" className={btn} onClick={async () => { const v = await getAccountEmailPassword(a.id); if (v != null) setEpw({ id: a.id, value: v, copied: false }); else setError('The email password could not be loaded. Try again.'); }}>Show</button>
                          ) : null}
                          <input ref={(el) => { emailPwRef.current[a.id] = el; }} type="text" autoComplete="off" placeholder={a.email_password_set ? 'new email password' : 'set email password'} className={`${field} min-w-0 flex-1`} />
                          <button type="button" className={btnAccent} disabled={busy} onClick={() => { const el = emailPwRef.current[a.id]; const v = (el?.value ?? '').trim(); if (!v) { setError('Type a password first.'); return; } void run(async () => { const r = await setAccountEmailPassword(a.id, v); if (r.ok && el) el.value = ''; return r; }); }}>Save</button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {a.hold_reason ? (
                    <div className="mt-3 border px-3 py-2 text-[13px]" style={{ borderColor: TONE.bad, color: TONE.bad }}>
                      Amazon: {a.hold_reason}
                    </div>
                  ) : null}
                  {logs?.id === a.id ? (
                    <div className="mt-3 overflow-hidden border border-divider font-mono text-xs">
                      {logs.lines === null ? (
                        <div className="px-3 py-2.5 text-muted">loading</div>
                      ) : logs.lines.length === 0 ? (
                        <div className="px-3 py-2.5 text-muted">no sessions logged yet</div>
                      ) : (
                        logs.lines.map((l, i) => (
                          <div key={l.at + i} className="flex items-start gap-3 border-b border-divider px-3 py-1.5 last:border-b-0">
                            <span className="mt-[5px] h-2 w-2 shrink-0 rounded-full" style={{ background: l.ok ? '#4ade80' : '#dc2626' }} />
                            <span className="w-[150px] shrink-0 text-muted" title={now ? timeAgo(l.at, now) : undefined}>
                              {new Date(l.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                            </span>
                            <span className="w-[230px] shrink-0 truncate text-fg" title={l.reason}>
                              {l.reason}
                            </span>
                            <span className="min-w-0 flex-1 break-words" style={{ color: l.ok ? undefined : '#ef4444' }}>
                              {l.result ?? (l.ok ? 'done' : 'failed')}
                            </span>
                            <span className="hidden w-[52px] shrink-0 text-right text-muted md:block">{l.seconds != null ? `${l.seconds}s` : ''}</span>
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
        })}
        {rows.length === 0 ? (
          <tr>
            <td colSpan={6} className="px-5 py-12 text-center font-mono text-[13px] text-muted">
              {data.accounts.length === 0 ? 'no accounts yet. add your first one with Add account.' : 'no accounts in this view.'}
            </td>
          </tr>
        ) : null}
                    </tbody>
                  </table>
                </div>
                {pager}
                </>
              ) : null}
            </div>
          );
        })}
      </section>
      {view === 'live' ? (() => {
        // Per-account performance for Active accounts: avg orders/day, lifetime orders, lifetime spend, and age.
        const live = data.accounts.filter((a) => (a.stage ?? 'live') === 'live');
        // warmup_started_at is the account's created_at (sent for every account), so it doubles as "date added".
        const ageDays = (a: OpsAccount): number | null => {
          if (!a.warmup_started_at) return null;
          const ms = Date.now() - new Date(a.warmup_started_at).getTime();
          if (!Number.isFinite(ms) || ms < 0) return null;
          return Math.floor(ms / 86400000);
        };
        const avgPerDay = (a: OpsAccount): number => {
          const d = ageDays(a);
          return Number(a.orders_total) / Math.max(1, d ?? 1);
        };
        const stats = [...live].sort((a, b) => Number(b.spent_total) - Number(a.spent_total));
        const totalOrders = live.reduce((s, a) => s + Number(a.orders_total), 0);
        const totalSpent = live.reduce((s, a) => s + Number(a.spent_total), 0);
        const totalReturns = live.reduce((s, a) => s + Number(a.returns_total ?? 0), 0);
        return (
          <div className="mt-5 border border-line bg-panel">
            <button
              type="button"
              aria-expanded={statsOpen}
              onClick={() => setStatsOpen((v) => !v)}
              className="flex min-h-[44px] w-full items-center gap-2 bg-transparent p-4 text-left hover:bg-raised/60"
            >
              <span aria-hidden="true" className="w-3 font-mono text-[13px] text-muted">{statsOpen ? '▾' : '▸'}</span>
              <span className="font-mono text-xs text-muted">account performance · {live.length} active</span>
            </button>
            {statsOpen ? (
              live.length === 0 ? (
                <p className="px-4 pb-4 font-mono text-[13px] text-muted">No active accounts yet.</p>
              ) : (
                <div className="overflow-x-auto px-2 pb-3 sm:px-4">
                  <table className="w-full min-w-[560px] font-mono text-[13px]">
                    <thead>
                      <tr className="border-b border-line text-muted">
                        <th className="px-3 py-2 text-left font-medium">account</th>
                        <th className="px-3 py-2 text-right font-medium">avg orders/day</th>
                        <th className="px-3 py-2 text-right font-medium">total orders</th>
                        <th className="px-3 py-2 text-right font-medium">total spent</th>
                        <th className="px-3 py-2 text-right font-medium">returns</th>
                        <th className="px-3 py-2 text-right font-medium">added</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.map((a) => {
                        const d = ageDays(a);
                        return (
                          <tr key={a.id} className="border-b border-divider last:border-b-0">
                            <td className="px-3 py-2 font-medium text-fg">{a.label}</td>
                            <td className="px-3 py-2 text-right text-fg">{avgPerDay(a).toFixed(1)}</td>
                            <td className="px-3 py-2 text-right text-fg">{a.orders_total}</td>
                            <td className="px-3 py-2 text-right text-fg">{money(Number(a.spent_total))}</td>
                            <td className="px-3 py-2 text-right text-fg">
                              {Number(a.returns_total ?? 0) === 0 ? <span className="text-muted">0</span> : (
                                <>
                                  {a.returns_total}
                                  {Number(a.returns_open ?? 0) > 0 ? <span className="text-warn"> · {a.returns_open} open</span> : null}
                                </>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right text-muted">
                              {a.warmup_started_at ? new Date(a.warmup_started_at).toLocaleDateString() : '—'}
                              {d !== null ? ` · ${d}d` : ''}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-line text-muted">
                        <td className="px-3 py-2 text-left font-medium">{live.length} accounts</td>
                        <td className="px-3 py-2" />
                        <td className="px-3 py-2 text-right text-fg">{totalOrders}</td>
                        <td className="px-3 py-2 text-right text-fg">{money(totalSpent)}</td>
                        <td className="px-3 py-2 text-right text-fg">{totalReturns}</td>
                        <td className="px-3 py-2" />
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )
            ) : null}
          </div>
        );
      })() : null}
      {view === 'warmup' ? (() => {
        const warm = data.accounts.filter((a) => (a.stage ?? 'live') === 'warmup');
        const active = warm
          .filter((a) => a.activity && a.activity_at && now && now - new Date(a.activity_at as string).getTime() < 180000)
          .sort((a, b) => new Date(b.activity_at as string).getTime() - new Date(a.activity_at as string).getTime());
        const activeIds = new Set(active.map((a) => a.id));
        const nextUp = warm
          .filter((a) => a.warmup_next_at && !activeIds.has(a.id) && a.status !== 'paused')
          .sort((a, b) => new Date(a.warmup_next_at as string).getTime() - new Date(b.warmup_next_at as string).getTime())
          .slice(0, 8);
        const when = (iso: string) => {
          const t = new Date(iso).getTime();
          if (!now || t <= now) return 'due now';
          return `next ${new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
        };
        return (
          <div className="mt-5 border border-line bg-panel">
            <button
              type="button"
              aria-expanded={liveOpen}
              onClick={() => setLiveOpen((v) => !v)}
              className="flex min-h-[44px] w-full items-center gap-2 bg-transparent p-4 text-left hover:bg-raised/60"
            >
              <span aria-hidden="true" className="w-3 font-mono text-[13px] text-muted">{liveOpen ? '▾' : '▸'}</span>
              <span className="relative flex h-2 w-2">
                {active.length > 0 ? <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-good opacity-75" /> : null}
                <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: active.length > 0 ? 'rgb(var(--good))' : 'rgb(var(--muted))' }} />
              </span>
              <span className="font-mono text-xs text-muted">live activity · {active.length} browsing now</span>
            </button>
            {liveOpen ? (
              <div className="px-4 pb-4">
                {active.length === 0 ? (
                  <p className="font-mono text-[13px] text-muted">Nothing browsing this exact moment — sessions run a few at a time and each lasts a few minutes. The schedule below shows what&apos;s next.</p>
                ) : (
                  <ul className="space-y-1.5 font-mono text-[13px]">
                    {active.map((a) => (
                      <li key={a.id} className="flex items-baseline gap-2">
                        <span className="shrink-0 font-semibold text-fg">{a.label}</span>
                        <span className="min-w-0 flex-1 truncate text-soft">{a.activity}</span>
                        <span className="shrink-0 text-xs text-muted">{a.box_name ?? ''}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {nextUp.length > 0 ? (
                  <div className="mt-3 border-t border-line pt-3">
                    <div className="mb-2 font-mono text-xs text-muted">next up</div>
                    <ul className="grid grid-cols-1 gap-x-6 gap-y-1 font-mono text-[13px] sm:grid-cols-2">
                      {nextUp.map((a) => (
                        <li key={a.id} className="flex items-baseline gap-2">
                          <span className="shrink-0 text-fg">{a.label}</span>
                          <span className="ml-auto shrink-0 text-xs" style={now && new Date(a.warmup_next_at as string).getTime() <= now ? { color: 'rgb(var(--good))' } : { color: 'rgb(var(--muted))' }}>
                            {when(a.warmup_next_at as string)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })() : null}
      {data.ip_gate ? (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-muted">
          <span>IP gate is per-account (toggle it on an account). Global:</span>
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={data.ip_gate.before_orders} disabled={busy}
              onChange={(e) => { const g = data.ip_gate!; void run(() => setIpGate(g.enabled, e.target.checked, g.budget)); }} />
            also check before orders
          </label>
          <span>checks today: <span className="font-mono" style={{ color: data.ip_gate.used >= data.ip_gate.budget ? TONE.bad : undefined }}>{data.ip_gate.used.toLocaleString()} / {data.ip_gate.budget.toLocaleString()}</span></span>
          <label className="inline-flex items-center gap-1.5">budget/day
            <input type="number" min={1} defaultValue={data.ip_gate.budget} disabled={busy} className={`${field} w-20`}
              onBlur={(e) => { const g = data.ip_gate!; const v = parseInt(e.target.value || '0', 10); if (v > 0 && v !== g.budget) void run(() => setIpGate(g.enabled, g.before_orders, v)); }} />
          </label>
        </div>
      ) : null}
    </>
  );
}
