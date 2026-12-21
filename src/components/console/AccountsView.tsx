'use client';

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { clearHold, createBrowsers, setAllWarmup, removeAccount, setOrdering, setAccountEngine, setAccountStage, setIpGate, setAccountIpGate, setIpTarget, requestIpCheck, getAccountPassword, getAccountEmailPassword, setAccountPassword, setAccountEmailPassword, getAllAccountLogs, type AllAccessLine, getAccountOrderSteps, type AccountOrderSteps, redeemCardTest, requestSignin, setWarmup, updateAccount, setPrimeActive, checkAccountBalance, clearReview, type AccountPatch, type Result } from '@/app/(console)/actions';
import { cardLabel, money, timeAgo } from '@/lib/format';
import type { OpsAccount, OpsAccounts, OpsDataUsage } from '@/lib/types';
import { AccessHead, Badge, btn as laneBtn, btnAccent as laneBtnAccent, btnSq as btn, btnAccentSq as btnAccent, CHIP, type ChipTone, Dot, ErrorNote, fieldSq as field, sessionLabel, statusChipClasses, TONE } from './ui';
import { usePaged } from './Pager';
import { useLive, useNow } from './useLive';
import { AccountModal } from './AccountModal';

type LossStats = {
  accounts_used: number; accounts_lost: number; account_loss_pct: number | null;
  orders_placed: number; orders_per_lost_account: number | null; loss_chance_per_order_pct: number | null;
  avg_orders_before_loss: number | null; median_orders_before_loss: number | null; avg_days_before_loss: number | null;
  amazon_cancels: number; cancel_pct: number | null;
  net_spend: number; written_off: number; loss_pct_of_spend: number | null; loss_per_order: number | null;
  lost: { label: string; orders: number; cancels: number; first_order: string | null; lost_at: string | null; days: number | null; written_off: number; reason: string }[];
};

// The A/B test on gift-card size, counted from the moment the groups were set.
type GroupStats = {
  started_at: string | null;
  groups: { grp: 'A' | 'B'; accounts: number; lost: number; orders: number; shipped: number; cancels: number; loads: number; loaded: number; biggest: number; written_off: number }[];
  before_loss: { label: string; grp: 'A' | 'B' | null; lost_at: string | null; orders_total: number; orders_24h: number; loads_24h: number; loaded_24h: number; biggest_24h: number | null; mins_load_to_last_order: number | null; longest_gap_h: number | null; ips_72h?: number; cities_72h?: string | null; carriers_72h?: string | null; accounts_sharing_ip?: number }[];
  daily?: { day: string; grp: 'A' | 'B'; orders: number; cancels: number; accounts_lost: number }[];
};
const GROUP_RULES: Record<'A' | 'B', string> = {
  A: 'Group A · normal limits: cards up to $15 (Tier 1) or $25 (Tier 2), one order a day.',
  B: 'Group B · one order a day, one card load a day, cards up to $50. Picked because one order a day on a day the account took a card ran 53 orders with 1 cancel and no bans.',
};

type Cat = 'active' | 'ordering_off' | 'warmup' | 'paused' | 'issue' | 'flagged';
type Filter = 'all' | Cat;

// Which status bucket an account falls in (mirrors statusOf's precedence), for sorting + filtering.
function statusCategory(a: OpsAccount): Cat {
  if (a.hold_reason) return 'flagged';
  if (a.robot_check_at) return 'issue';
  if (a.status === 'locked' || a.session_state === 'locked') return 'issue';
  if (a.browser_state === 'open' && (a.browser_note ?? '').startsWith('NEEDS YOU')) return 'issue';
  if (a.session_state === 'verification') return 'issue';
  if (a.box_id && a.box_online !== true) return 'issue';
  if (a.session_state === 'needs_sign_in') return 'issue';
  if (a.status === 'paused') return 'paused';
  if (!a.box_id) return 'issue';
  if (a.signin_requested_at || a.browser_state || a.in_use_elsewhere) return 'active';
  if (isWarming(a)) return 'warmup';
  if (a.ordering_enabled === false) return 'ordering_off';
  // 'unknown' session (resting state after a worker check) is not an issue — real sign-in
  // problems are bucketed above via needs_sign_in / verification / locked.
  return 'active';
}

// Sort relevancy (top → bottom): Active → Cooldown → Auto Pause → Paused → Warm Up → everything
// else (ordering off / flagged / issues). Cooldown and Auto Pause live inside the 'active' bucket
// (both are live, ordering-on accounts), so we split them out here from their live sub-state.
function sortRank(a: OpsAccount, now: number): number {
  const cat = statusCategory(a);
  if (cat === 'active') {
    const cooling = !!a.cooldown_until && new Date(a.cooldown_until).getTime() > now;
    if (cooling) return 1;      // Cooldown — resting after a recent order
    if (isMaxed(a)) return 2;   // Auto Pause — hit its open/daily cap
    return 0;                   // Active — free to take an order
  }
  if (cat === 'paused') return 3;   // Paused — manually
  if (cat === 'warmup') return 4;   // Warm Up Mode
  return 5;                         // ordering off / flagged / issues
}

function needsAttention(a: OpsAccount): boolean {
  return Boolean(a.hold_reason) || Boolean(a.robot_check_at) || (a.browser_note ?? '').startsWith('NEEDS YOU') || a.status === 'locked' || a.session_state === 'needs_sign_in' || a.session_state === 'verification' || a.session_state === 'locked';
}

function isReady(a: OpsAccount): boolean {
  return (a.status === 'active' || a.status === 'warming') && a.session_state === 'signed_in' && a.box_online === true;
}

function isWarming(a: OpsAccount): boolean {
  return Boolean(a.warmup_until && new Date(a.warmup_until).getTime() > Date.now());
}

/**
 * The one status shown per account (dot + column). Green = ordering on and all systems go;
 * yellow = active but not ordering (ordering off / warm-up); red = an issue to fix
 * (sign-in, verification, bot check, hold, locked, vps offline); grey/blue = idle or in-flight.
 */
// A live, ordering-on account that can't take an order this second because it hit its open-order
// or daily-order cap: shown "Active - Paused" (yellow). Only truly free accounts stay green "Active".
function isMaxed(a: OpsAccount): boolean {
  const dailyMaxed = Number(a.orders_today) >= Number(a.daily_order_cap);
  const openMaxed = a.max_pending_orders != null && Number(a.open_orders ?? 0) >= Number(a.max_pending_orders);
  return dailyMaxed || openMaxed;
}
function statusOf(a: OpsAccount, now: number): { text: string; tone: ChipTone } {
  // Red — needs attention
  if (a.hold_reason) return { text: 'Flagged', tone: 'bad' };
  if (a.robot_check_at) return { text: 'Bot check', tone: 'bad' };
  if (a.status === 'locked' || a.session_state === 'locked') return { text: 'Locked', tone: 'bad' };
  if (a.browser_state === 'open' && (a.browser_note ?? '').startsWith('NEEDS YOU')) return { text: 'Needs you', tone: 'bad' };
  if (a.session_state === 'verification') return { text: 'Verification', tone: 'bad' };
  if (a.box_id && a.box_online !== true) return { text: 'VPS offline', tone: 'bad' };
  if (a.session_state === 'needs_sign_in') return { text: 'Sign-in needed', tone: 'bad' };
  // Yellow — Amazon cancelled an order on this account; ordering paused until reviewed
  if (a.review_reason) return { text: 'Cancelled order · check', tone: 'warn' };
  // Grey — intentionally idle / not set up
  if (a.status === 'paused') return { text: 'Paused', tone: 'muted' };
  if (!a.box_id) return { text: 'No VPS', tone: 'muted' };
  // Blue — transient, in-flight (not an error)
  if (a.signin_requested_at) return { text: a.signin_note ?? 'Signing in', tone: 'accent' };
  if (a.browser_state) return { text: a.browser_state === 'open' ? 'Browser open' : 'Opening browser', tone: 'accent' };
  if (a.in_use_elsewhere) return { text: 'In use', tone: 'accent' };
  // Yellow — active but not ordering
  if (isWarming(a)) return { text: 'Warm Up Mode', tone: 'warn' };
  if (a.ordering_enabled === false) return { text: 'Ordering off', tone: 'warn' };
  // session_state 'unknown' here is the normal resting state after a balance/Prime check — not a
  // sign-in problem (those are caught above as needs_sign_in/verification/locked). It stays Active.
  // Yellow — fully live but temporarily paused because its caps are maxed (cooldown keeps its own blue chip).
  const cooling = !!a.cooldown_until && new Date(a.cooldown_until).getTime() > now;
  if (!cooling && isMaxed(a)) return { text: 'Auto Pause', tone: 'accent' };
  // Green — signed in, ordering on, free to take an order
  return { text: 'Active', tone: 'good' };
}

// Maturity tier chip. Tier 0 splits into "browser" (no login yet) vs "T0" (login added, no first order).
const TIER_NEXT: Record<number, number | null> = { 0: 1, 1: 8, 2: 24, 3: null };
function tierInfo(a: OpsAccount): { label: string; tone: ChipTone } {
  const t = a.tier ?? 0;
  if (t >= 3) return { label: 'T3', tone: 'good' };
  if (t === 2) return { label: 'T2', tone: 'accent' };
  if (t === 1) return { label: 'T1', tone: 'muted' };
  const hasLogin = !!a.password_set || (!!a.login_email && a.login_email !== '(not set yet)');
  return hasLogin ? { label: 'T0', tone: 'warn' } : { label: 'browser', tone: 'muted' };
}

const TONE_COLOR: Record<ChipTone, string> = { good: TONE.good, warn: TONE.warn, bad: TONE.bad, accent: 'rgb(var(--accent))', muted: TONE.muted, violet: 'rgb(var(--violet))', pink: 'rgb(var(--pink))' };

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
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle whitespace-nowrap';
// Custom Access-style dropdown menu (replaces the OS-native <select> so it matches the UI).
const MI = 'flex w-full items-center justify-between gap-3 px-3 py-2 text-left font-mono text-[12px] text-fg hover:bg-raised disabled:cursor-not-allowed disabled:opacity-40';
const MH = 'px-3 pt-2.5 pb-1 font-mono text-[10px] font-bold uppercase tracking-wide text-muted';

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
  // Per-second tick so cooldown countdowns run live (useNow only ticks every 15s). Runs only while cooling.
  const [, setCdTick] = useState(0);
  useEffect(() => {
    const anyCooling = data.accounts.some((a) => a.cooldown_until && new Date(a.cooldown_until).getTime() > Date.now());
    if (!anyCooling) return;
    const t = setInterval(() => setCdTick((x) => (x + 1) % 3600), 1000);
    return () => clearInterval(t);
  }, [data]);
  // The lanes: live (order-eligible, the default), warm-up (browse-only), and archived (Trash — inert).
  // 'banned' is the Banned / suspended folder: accounts Amazon locked. Kept with their history, hidden from the main list, not Trash.
  const [view, setView] = useState<'live' | 'warmup' | 'archived' | 'banned'>('live');
  const [filter, setFilter] = useState<Filter>('all');
  // Per-account detail panels stay collapsed by default; several can be open at once.
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  // Accounts are grouped into one folder per supplier; the main folder is open by default.
  const [folder, setFolder] = useState('amazon');
  // The live-activity panel (warm-up page) sits below the folders and starts minimized.
  const [liveOpen, setLiveOpen] = useState(false);
  // The account-performance panel (Active accounts page) sits below the folders and starts minimized.
  const [statsOpen, setStatsOpen] = useState(false);
  // Loss tracking for that panel: how often an account is lost, how many orders it gets first, and the money lost.
  const { data: loss } = useLive<LossStats | null>('dd_ops_loss_stats', undefined, null, '', 120000);
  const { data: groupStats } = useLive<GroupStats | null>('dd_ops_group_stats', undefined, null, '', 120000);
  // Show only one side of the A/B test ('' shows every account).
  const [abFilter, setAbFilter] = useState<'' | 'A' | 'B'>('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editId, setEditId] = useState('');
  const [copied, setCopied] = useState('');
  const [pw, setPw] = useState<{ id: string; value: string; copied: boolean } | null>(null);
  const [epw, setEpw] = useState<{ id: string; value: string; copied: boolean } | null>(null);
  const [menuId, setMenuId] = useState('');
  const [pwOpen, setPwOpen] = useState<Set<string>>(() => new Set());
  const amzPwRef = useRef<Record<string, HTMLInputElement | null>>({});
  const emailPwRef = useRef<Record<string, HTMLInputElement | null>>({});
  const [allLogs, setAllLogs] = useState<{ reason: string; lines: AllAccessLine[] | null } | null>(null);
  // Lazy-loaded order-steps timeline, keyed by account id (null data = loading).
  const [steps, setSteps] = useState<{ id: string; data: AccountOrderSteps | null } | null>(null);
  const loadSteps = async (accountId: string) => {
    if (steps?.id === accountId) { setSteps(null); return; }
    setSteps({ id: accountId, data: null });
    const data = await getAccountOrderSteps(accountId);
    setSteps({ id: accountId, data: data ?? { dd_number: null, events: [] } });
  };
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

  // Counts reflect only the lane + folder currently in view, not the whole fleet.
  const counts = useMemo(() => {
    const inView = data.accounts.filter((a) => (a.stage ?? 'live') === view && (a.supplier || 'amazon') === folder);
    const c: Record<'all' | Cat, number> = { all: inView.length, active: 0, ordering_off: 0, warmup: 0, paused: 0, issue: 0, flagged: 0 };
    for (const a of inView) c[statusCategory(a)]++;
    return c;
  }, [data.accounts, view, folder]);

  const suppliers = Array.from(new Set(['amazon', ...data.accounts.map((a) => a.supplier || 'amazon')])).sort();
  const liveCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'live').length;
  const warmupCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'warmup').length;
  const archivedCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'archived').length;
  const bannedCount = data.accounts.filter((a) => (a.stage ?? 'live') === 'banned').length;
  const rows = data.accounts
    .filter((a) => {
      if ((a.stage ?? 'live') !== view) return false;
      if ((a.supplier || 'amazon') !== folder) return false;
      if (filter !== 'all' && statusCategory(a) !== filter) return false;
      if (abFilter && a.ab_group !== abFilter) return false;
      return true;
    })
    .sort((x, y) => sortRank(x, Date.now()) - sortRank(y, Date.now()) || x.label.localeCompare(y.label));

  const { shown, pager } = usePaged(rows, `${view}:${folder}:${filter}:${abFilter}`, 50);
  const ordersToday = data.accounts.reduce((sum, a) => sum + Number(a.orders_today), 0);
  const capacity = data.accounts.filter((a) => a.status === 'active' || a.status === 'warming').reduce((sum, a) => sum + Number(a.daily_order_cap), 0);

  // Fleet-wide snapshot for the summary strip: where every account stands, how many order slots are
  // actually free right now, and the dollars we can spend (active accounts' cards + unassigned reserve).
  const fleet = useMemo(() => {
    const now = Date.now();
    let active = 0, paused = 0, cooldown = 0, ordersOff = 0, warmup = 0, flagged = 0, slots = 0, funds = 0;
    for (const a of data.accounts) {
      const stage = a.stage ?? 'live';
      if (stage === 'archived' || stage === 'banned') continue;
      if (stage === 'warmup') { warmup++; continue; }
      const attention = !!a.hold_reason || !!a.robot_check_at || a.status === 'locked' || a.session_state === 'locked'
        || (a.browser_state === 'open' && (a.browser_note ?? '').startsWith('NEEDS YOU'))
        || a.session_state === 'verification' || (!!a.box_id && a.box_online !== true) || a.session_state === 'needs_sign_in';
      if (attention) { flagged++; continue; }
      if (a.status === 'paused' || a.ordering_enabled === false) { ordersOff++; continue; }
      // session_state here is 'signed_in' or the normal resting 'unknown' (real sign-in problems —
      // needs_sign_in/verification/locked — are already counted as flagged above). The dispatcher
      // orders fine on both, so both count toward free capacity and spendable funds.
      if (!a.box_id) { ordersOff++; continue; }
      // Live, ordering on, session ok → its gift-card balance is spendable.
      funds += Number(a.gc_balance || 0);
      const cooling = !!a.cooldown_until && new Date(a.cooldown_until).getTime() > now;
      if (cooling) { cooldown++; continue; }
      const dailyRem = Math.max(0, Number(a.daily_order_cap) - Number(a.orders_today));
      const openRem = a.max_pending_orders != null ? Math.max(0, Number(a.max_pending_orders) - Number(a.open_orders ?? 0)) : dailyRem;
      const free = Math.min(dailyRem, openRem);
      if (free <= 0) paused++; else { active++; slots += free; }
    }
    const reserve = Number(data.reserve || 0);
    return { active, paused, cooldown, ordersOff, warmup, flagged, slots, funds, reserve, dollars: funds + reserve };
  }, [data]);

  return (
    <>
      <AccessHead
        title="Accounts"
        meta={`${counts.active} of ${counts.all} active`}
        stats={[
          { label: 'Active', value: String(fleet.active), tone: fleet.active > 0 ? 'good' : undefined },
          { label: 'Auto Pause', value: String(fleet.paused), tone: fleet.paused > 0 ? 'accent' : undefined },
          { label: 'Cooldown', value: String(fleet.cooldown), tone: fleet.cooldown > 0 ? 'accent' : undefined },
          { label: 'Orders off', value: String(fleet.ordersOff) },
          { label: 'Warm-up', value: String(fleet.warmup) },
          { label: 'Flagged', value: String(fleet.flagged), tone: fleet.flagged > 0 ? 'bad' : undefined },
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

      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 font-mono text-[13px] text-muted">
        <span>Order capacity: <b className="text-fg">{fleet.slots}</b></span>
        <span>Fund capacity: <b className="text-good">{money(fleet.dollars)}</b></span>
      </div>

      <ErrorNote message={error} />

      {adding || editId ? (
        <AccountModal
          key={editId || 'new'}
          account={data.accounts.find((x) => x.id === editId) ?? null}
          data={data}
          defaultStage="warmup"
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


      <div role="tablist" aria-label="Account lane" className="mb-5 flex gap-2">
        {([['live', 'Active accounts', liveCount], ['warmup', 'Warm up', warmupCount], ['banned', 'Banned / suspended', bannedCount], ['archived', 'Trash', archivedCount]] as [typeof view, string, number][]).map(([v, label, n]) => (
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
      {view === 'banned' ? (
        <p className="mb-4 text-[13px] text-muted">
          Accounts Amazon banned or suspended. They do nothing — no orders, no warm-up, no checks — and are kept here with their history. An account lands here by itself when a box sees Amazon&apos;s &quot;Account on hold&quot; page.
        </p>
      ) : null}
      {view === 'archived' ? (
        <p className="mb-4 text-[13px] text-muted">
          Trashed accounts do nothing — no orders, no warm-up, no checks. They stay here in case you need their details or history. Restore one to a lane, or remove it for good.
        </p>
      ) : null}

      <div role="tablist" aria-label="Account filter" className="-mx-3 mb-4 flex gap-1 overflow-x-auto border-b border-line px-3 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
        {(['all', 'active', 'ordering_off', 'warmup', 'paused', 'issue', 'flagged'] as Filter[]).map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            onClick={() => setFilter(f)}
            className="-mb-px inline-flex min-h-[44px] shrink-0 items-center gap-2 border-b-2 bg-transparent px-3 text-sm font-medium sm:px-3.5"
            style={{ borderBottomColor: filter === f ? 'rgb(var(--accent))' : 'transparent', color: filter === f ? 'rgb(var(--strong))' : 'rgb(var(--muted))' }}
          >
            {({ all: 'All', active: 'Active', ordering_off: 'Ordering Off', warmup: 'Warm-Up', paused: 'Paused', issue: 'Issue', flagged: 'Flagged' } as Record<Filter, string>)[f]}
            <span className="rounded-full bg-chip px-[7px] py-0.5 font-mono text-xs text-soft">{counts[f]}</span>
          </button>
        ))}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button type="button" className={btn} aria-expanded={allLogs !== null} onClick={() => (allLogs ? setAllLogs(null) : void loadAllLogs(''))}>
          {allLogs ? 'Hide activity log' : 'Activity log'}
        </button>
        {(['A', 'B'] as const).map((g) => (
          <button
            key={g}
            type="button"
            aria-pressed={abFilter === g}
            title={GROUP_RULES[g]}
            onClick={() => setAbFilter((cur) => (cur === g ? '' : g))}
            className={abFilter === g ? `${btn} !border-accent !text-accent` : btn}
          >
            Group {g}
            <span className="ml-1.5 rounded-full bg-chip px-[7px] py-0.5 font-mono text-xs text-soft">{data.accounts.filter((a) => a.ab_group === g && (a.stage ?? 'live') === view).length}</span>
          </button>
        ))}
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
                        <th className={DS_TH}><span className={DS_TH_INNER}>Tier</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Box</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Email</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Today</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Open</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>GC</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Code</span></th>
                      </tr>
                    </thead>
                    <tbody>
        {shown.map((a) => {
          const isOpen = open.has(a.id);
          const full = Number(a.orders_today) >= Number(a.daily_order_cap);
          const paused = a.status === 'paused';
          const warming = isWarming(a);
          const stat = statusOf(a, Date.now());
          // Cooldown: resting after a recent order. Overrides the green "Active" with a blue countdown.
          const cooldownMs = a.cooldown_until ? new Date(a.cooldown_until).getTime() - Date.now() : 0;
          const cooling = cooldownMs > 0 && stat.tone === 'good';
          const toggle = () => setOpen((prev) => { const n = new Set(prev); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; });
          return (
            <Fragment key={a.id}>
              <tr className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised" onClick={toggle}>
                {/* Account */}
                <td className={DS_TD}>
                  <span className="flex items-center gap-2">
                    <span aria-hidden="true" className="w-3 shrink-0 font-mono text-[11px] text-muted">{isOpen ? '▾' : '▸'}</span>
                    <Dot color={TONE_COLOR[stat.tone]} />
                    <span className="shrink-0 font-mono text-[13px] font-medium text-fg">{a.label}</span>
                    {a.current_order ? (
                      <span
                        className="shrink-0 border border-accent bg-accent/10 px-1.5 font-mono text-[10px] font-bold leading-4 text-accent"
                        title={`Placing order ${a.current_order} right now${a.activity ? ` · ${a.activity}` : ''}`}
                      >
                        <span className="dd-working">ordering</span>
                      </span>
                    ) : null}
                    {a.risk_until && new Date(a.risk_until).getTime() > Date.now() ? (
                      <span
                        className="shrink-0 border border-[#d97706] bg-[#d97706]/10 px-1.5 font-mono text-[10px] font-bold leading-4 text-[#d97706]"
                        title={`${a.risk_reason ?? 'Came back on a new city after a day or more away.'} No orders until ${new Date(a.risk_until).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`}
                      >
                        {(a.risk_reason ?? '').startsWith('carrier switch') ? 'risk · carrier switch' : 'risk · new city'}
                      </span>
                    ) : null}
                    {a.drain_only ? (
                      <span
                        className="shrink-0 border border-[#b45309] bg-[#b45309]/10 px-1.5 font-mono text-[10px] font-bold leading-4 text-[#b45309]"
                        title={`${a.drain_reason ?? 'Amazon cancelled an order right after it was placed.'} This account gets no more gift cards. It only takes orders its own balance covers, until it is empty.`}
                      >
                        drain only
                      </span>
                    ) : null}
                    {a.ab_group ? (
                      <span
                        className={`shrink-0 border px-1 font-mono text-[10px] font-bold leading-4 ${a.ab_group === 'B' ? 'border-accent text-accent' : 'border-edge text-muted'}`}
                        title={GROUP_RULES[a.ab_group]}
                        aria-label={GROUP_RULES[a.ab_group]}
                      >
                        {a.ab_group}
                      </span>
                    ) : null}
                    <span className="shrink-0 border border-edge px-1.5 py-px font-mono text-[10px] font-semibold text-muted">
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
                  <span className="inline-flex items-center gap-2">
                    {cooling ? (
                      <span className={`${CHIP} ${statusChipClasses('accent')}`} title={`Resting after a recent order · until ${new Date(a.cooldown_until as string).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}>
                        cooldown · {Math.floor(cooldownMs / 60000)}:{String(Math.floor((cooldownMs % 60000) / 1000)).padStart(2, '0')}
                      </span>
                    ) : (
                      <span className={`${CHIP} ${statusChipClasses(stat.tone)}`}>{stat.text}</span>
                    )}
                    {a.current_order ? <span className="font-mono text-[11px] text-muted">{a.current_order}</span> : null}
                  </span>
                </td>
                {/* Tier */}
                <td className={DS_TD}>
                  {(() => {
                    const ti = tierInfo(a);
                    const next = TIER_NEXT[a.tier ?? 0];
                    return (
                      <span
                        className={`${CHIP} ${statusChipClasses(ti.tone)}`}
                        title={a.tier_locked ? 'Tier locked — manual caps' : next != null ? `${a.clean_orders ?? 0} / ${next} clean orders to next tier` : `${a.clean_orders ?? 0} clean orders`}
                      >
                        {ti.label}{a.tier_locked ? ' 🔒' : ''}
                      </span>
                    );
                  })()}
                </td>
                {/* Box */}
                <td className={DS_TD}>
                  <span className="font-mono text-[12px] text-muted">{[a.box_name ?? 'no vps', a.engine === 'multilogin' ? 'Multilogin' : 'Kameleo'].join(' · ')}</span>
                </td>
                {/* Email */}
                <td className={DS_TD}>
                  <span className="font-mono text-[12px] text-muted" title={a.login_email ?? ''}>{a.login_email ?? '—'}</span>
                </td>
                {/* Today */}
                <td className={`${DS_TD} text-right`} style={{ color: full ? TONE.warn : undefined }}>
                  {a.orders_today} / {a.daily_order_cap}
                </td>
                {/* Open (pending) orders vs cap */}
                <td className={`${DS_TD} text-right`}>
                  <span
                    className="font-mono text-[12px]"
                    style={{ color: a.max_pending_orders != null && Number(a.open_orders) >= Number(a.max_pending_orders) ? TONE.warn : 'rgb(var(--muted))' }}
                    title="Open orders (placed, not yet shipped) vs the open-orders cap"
                  >
                    {a.open_orders}{a.max_pending_orders != null ? ` / ${a.max_pending_orders}` : ''}
                  </span>
                </td>
                {/* GC balance */}
                <td className={`${DS_TD} text-right`}>
                  <span className="font-mono text-[12px]" style={{ color: Number(a.gc_balance) > 0 ? TONE.good : 'rgb(var(--muted))' }}>
                    ${Number(a.gc_balance).toFixed(2)}
                  </span>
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
                  <td colSpan={9} className="border-b border-line bg-raised/30 p-0">
                <div className="px-3 py-4 sm:px-6 sm:py-5">
                  {a.hold_reason ? (
                    <div className="mb-4 border px-3 py-2.5" style={{ borderColor: TONE.bad, background: 'rgba(255,120,120,0.08)' }}>
                      <div className="mb-0.5 font-mono text-[11px] font-bold uppercase tracking-wide" style={{ color: TONE.bad }}>Amazon flag</div>
                      <div className="font-mono text-[13px]" style={{ color: TONE.bad }}>{a.hold_reason}</div>
                    </div>
                  ) : null}
                  {a.review_reason ? (
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border px-3 py-2.5" style={{ borderColor: 'rgb(250,204,21)', background: 'rgba(250,204,21,0.10)' }}>
                      <div className="min-w-0">
                        <div className="mb-0.5 font-mono text-[11px] font-bold uppercase tracking-wide" style={{ color: 'rgb(250,204,21)' }}>Ordering paused · check account</div>
                        <div className="font-mono text-[13px] text-soft">{a.review_reason} — ordering is off until you review and turn it back on.</div>
                      </div>
                      <button type="button" disabled={busy} className={btnAccent} onClick={() => void run(() => clearReview(a.id))}>
                        Reviewed · turn ordering on
                      </button>
                    </div>
                  ) : null}
                  {/* Live working bar — shows only while a worker action is in progress (not the result/idle note). */}
                  {a.activity && a.activity_at && now && now - new Date(a.activity_at as string).getTime() < 90000
                    && !/(gift card (not )?added|balance read|did not finish|^signed in|^done\b|not added|complete)/i.test(a.activity) ? (
                    <div className="mb-4 flex items-center gap-2.5 border px-3 py-2 font-mono text-[12px]" style={{ borderColor: 'rgb(var(--accent) / 0.4)', background: 'rgb(var(--accent) / 0.06)' }}>
                      <span aria-hidden className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full" style={{ background: 'rgb(var(--accent))' }} />
                      <span className="shrink-0 font-bold uppercase tracking-wide text-accent">working</span>
                      <span className="dd-working min-w-0 flex-1 truncate text-soft">{a.activity}</span>
                    </div>
                  ) : null}
                  {/* Order steps — drop down to scroll the latest order's progress (funding → … → ordered). */}
                  <div className="mb-4 border border-line bg-ink">
                    <button
                      type="button"
                      onClick={() => void loadSteps(a.id)}
                      aria-expanded={steps?.id === a.id}
                      className="flex w-full items-center justify-between px-3 py-2 font-mono text-[12px] text-soft hover:bg-raised/60"
                    >
                      <span className="font-bold uppercase tracking-wide">order steps{a.current_order ? ` · ${a.current_order}` : ''}</span>
                      <span className="text-muted">{steps?.id === a.id ? '▴' : '▾'}</span>
                    </button>
                    {steps?.id === a.id ? (
                      <div className="max-h-64 overflow-y-auto border-t border-divider px-3 py-2">
                        {steps.data === null ? (
                          <div className="font-mono text-[12px] text-muted">loading…</div>
                        ) : steps.data.events.length === 0 ? (
                          <div className="font-mono text-[12px] text-muted">{steps.data.dd_number ? 'no steps recorded yet' : 'no orders on this account yet'}</div>
                        ) : (
                          <>
                            <div className="mb-1.5 font-mono text-[11px] text-muted">{steps.data.dd_number}{steps.data.status ? ` · ${steps.data.status}` : ''}</div>
                            <ol className="space-y-1 font-mono text-[12px]">
                              {steps.data.events.map((e, i) => (
                                <li key={i} className="flex gap-2.5">
                                  <span className="shrink-0 text-muted">{e.at ? new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}</span>
                                  <span className="shrink-0 font-semibold text-accent">{e.type}</span>
                                  <span className="min-w-0 break-all text-soft">{e.detail ?? ''}</span>
                                </li>
                              ))}
                            </ol>
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {/* One row of controls: the ordering switch, one Actions menu, and the live browser link when it is open. */}
                  <div className="mb-4 flex flex-wrap items-center gap-2.5">
                    {((a.stage ?? 'live') === 'archived' || a.stage === 'banned') ? (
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
                    <div className="relative">
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={menuId === a.id}
                        disabled={busy}
                        className={`${btnAccent} max-w-[230px]`}
                        onClick={() => setMenuId(menuId === a.id ? '' : a.id)}
                      >
                        Actions<span aria-hidden="true" className="ml-2 text-[10px]">▾</span>
                      </button>
                      {menuId === a.id ? (
                        <>
                          <div className="fixed inset-0 z-40" onClick={() => setMenuId('')} role="presentation" />
                          <div role="menu" className="absolute left-0 z-50 mt-1 min-w-[244px] border border-line bg-panel py-1 shadow-[0_10px_28px_rgba(0,0,0,0.45)]">
                            <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); setEditId(a.id); }}>Edit details</button>
                            <button
                              type="button"
                              role="menuitem"
                              className={MI}
                              disabled={Boolean(a.signin_requested_at) || a.box_online !== true}
                              onClick={() => { setMenuId(''); void run(() => requestSignin(a.id)); }}
                            >
                              {a.signin_requested_at ? 'Signing in…' : a.session_state === 'signed_in' ? 'Check sign-in' : 'Sign in now'}
                            </button>

                            <div className="my-1 border-t border-divider" />
                            <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); void run(() => setWarmup(a.id, warming ? 0 : 365)); }}>
                              <span>Warm-Up Mode</span>
                              <span className="font-mono text-[11px]" style={{ color: warming ? TONE.good : 'rgb(var(--muted))' }}>{warming ? 'ON' : 'OFF'}</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={MI}
                              onClick={() => {
                                setMenuId('');
                                const name = window.prompt('Name of this account\'s profile in Multilogin (exactly as it shows there):', a.mlx_profile ?? a.label);
                                if (name && name.trim()) void run(() => setAccountEngine(a.id, 'multilogin', name.trim()));
                              }}
                            >
                              <span>{a.engine === 'multilogin' ? 'Multilogin' : 'Kameleo'}</span>
                              <span className="font-mono text-[11px] text-muted">change</span>
                            </button>

                            <div className="my-1 border-t border-divider" />
                            <div className={MH}>Account</div>
                            {((a.stage ?? 'live') === 'archived' || a.stage === 'banned') ? (
                              <button type="button" role="menuitem" className={`${MI} text-bad`} onClick={() => { setMenuId(''); if (window.confirm(`Remove ${a.label} from DiceDrop? Its saved passwords, logs and screenshots are deleted. Its orders stay in the Orders list.`)) void run(() => removeAccount(a.id)); }}>Remove account</button>
                            ) : (
                              <>
                                <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); if (window.confirm(`Move ${a.label} to Trash? It stops all activity but is kept so you can restore it.`)) void run(() => setAccountStage(a.id, 'archived')); }}>Move to Trash</button>
                                <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); if (window.confirm(`Move ${a.label} to Banned / suspended? It stops all activity and is kept with its history.`)) void run(() => setAccountStage(a.id, 'banned')); }}>Move to Banned / suspended</button>
                                {(a.hold_reason || a.robot_check_at) ? <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); void run(() => clearHold(a.id)); }}>Account verified · clear flag</button> : null}
                                <button type="button" role="menuitem" className={MI} onClick={() => { setMenuId(''); void patch(a.id, { status: paused ? 'active' : 'paused' }); }}>{paused ? 'Resume' : 'Pause'}</button>
                              </>
                            )}
                          </div>
                        </>
                      ) : null}
                    </div>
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
                    {((a.stage ?? 'live') !== 'archived' && a.stage !== 'banned') ? (
                      <button
                        type="button"
                        className={btn}
                        disabled={busy || a.box_online !== true}
                        title="Sign in and load ONE lowest-denomination gift card. Pressing again while it's loading does nothing; a fresh add after it finishes is allowed."
                        onClick={() => void run(() => redeemCardTest(a.id))}
                      >
                        + Add Gift Card
                      </button>
                    ) : null}
                    {((a.stage ?? 'live') !== 'archived' && a.stage !== 'banned') ? (
                      <button
                        type="button"
                        className={a.prime_started_at ? btn : btnAccent}
                        disabled={busy}
                        title={a.prime_started_at
                          ? 'Turn Prime tracking off for this account.'
                          : 'Mark Prime active now (renewal in 30 days) and queue a balance read to catch the activation charge.'}
                        onClick={() => void run(() => setPrimeActive(a.id, !a.prime_started_at))}
                      >
                        {a.prime_started_at ? 'Prime off' : 'Prime Activated'}
                      </button>
                    ) : null}
                    {a.prime_started_at && ((a.stage ?? 'live') !== 'archived' && a.stage !== 'banned') ? (
                      <button
                        type="button"
                        className={btn}
                        disabled={busy || a.box_online !== true}
                        title="Sign in and read the live Amazon balance now (reconciles our records / catches a Prime charge)."
                        onClick={() => void run(() => checkAccountBalance(a.id))}
                      >
                        Check balance
                      </button>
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
                          ['prime', a.prime_started_at
                            ? `active · added ${new Date(a.prime_started_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}${a.prime_renews_at ? ` · next charge ${new Date(a.prime_renews_at + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : ''}${Number(a.prime_reserve) > 0 ? ` · $${Number(a.prime_reserve).toFixed(2)} reserved` : ''}`
                            : 'off'],
                        ]}
                      />
                      <div className="mt-4 space-y-3 border-t border-divider pt-3">
                        {/* vps */}
                        <div className="grid grid-cols-[76px_1fr] items-center gap-3">
                          <label htmlFor={`bx-${a.id}`} className="flex items-center gap-2 font-mono text-xs text-muted">
                            <Dot color={a.box_id ? (a.box_online ? TONE.good : TONE.bad) : TONE.muted} /> vps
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
                        {/* ip gate */}
                        <div className="grid grid-cols-[76px_1fr] items-start gap-3">
                          <span className="pt-1.5 font-mono text-xs text-muted">ip gate</span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="inline-flex overflow-hidden border border-edge" role="group" aria-label={`IP gate for ${a.label}`}>
                                <button
                                  type="button"
                                  disabled={busy || a.ip_gate_on}
                                  className="px-3 py-1 font-mono text-[12px] font-semibold disabled:cursor-default"
                                  style={a.ip_gate_on ? { background: 'rgba(52,211,153,0.18)', color: 'rgb(52,211,153)' } : { color: 'rgb(var(--muted))' }}
                                  onClick={() => void run(() => setAccountIpGate(a.id, true))}
                                >
                                  ON
                                </button>
                                <button
                                  type="button"
                                  disabled={busy || !a.ip_gate_on}
                                  className="border-l border-edge px-3 py-1 font-mono text-[12px] font-semibold disabled:cursor-default"
                                  style={!a.ip_gate_on ? { background: 'rgba(250,204,21,0.18)', color: 'rgb(250,204,21)' } : { color: 'rgb(var(--muted))' }}
                                  onClick={() => void run(() => setAccountIpGate(a.id, false))}
                                >
                                  OFF
                                </button>
                              </div>
                              <span className="font-mono text-[11px] text-muted">{a.ip_gate_on ? 'checks the IP before opening the account' : 'not checking the IP'}</span>
                            </div>
                            {(() => {
                              const ipl = a.ip_last as (OpsAccount['ip_last'] & { error?: string }) | null | undefined;
                              const checking = Boolean(a.ip_check_requested_at);
                              const hasIp = Boolean(ipl?.ip);
                              const desc = checking
                                ? 'checking…'
                                : hasIp
                                ? `${ipl?.ip} · ${ipl?.carrier || '?'} · ${ipl?.is_mobile ? 'mobile' : 'non-mobile'}`
                                : (a.ip_home_carrier || a.ip_home_region)
                                ? `home: ${[a.ip_home_carrier, a.ip_home_region].filter(Boolean).join(', ')}`
                                : 'not checked yet';
                              const clean = hasIp ? Boolean(ipl?.pass) : null;
                              return (
                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                  {!a.ip_gate_on ? (
                                    <span className="shrink-0 border border-edge px-1.5 py-px font-mono text-[10px] font-bold uppercase text-muted">off · unavailable</span>
                                  ) : clean !== null ? (
                                    <span
                                      className="shrink-0 border px-1.5 py-px font-mono text-[10px] font-bold uppercase"
                                      style={clean
                                        ? { borderColor: 'rgba(52,211,153,0.5)', background: 'rgba(52,211,153,0.12)', color: 'rgb(52,211,153)' }
                                        : { borderColor: 'rgba(255,120,120,0.5)', background: 'rgba(255,120,120,0.12)', color: 'rgb(255,120,120)' }}
                                    >
                                      {clean ? 'clean' : 'flagged'}
                                    </span>
                                  ) : null}
                                  <span className="min-w-0 font-mono text-[12px] text-soft">{desc}</span>
                                </div>
                              );
                            })()}
                          </div>
                        </div>
                        {/* ip target */}
                        <div className="grid grid-cols-[76px_1fr] items-center gap-3">
                          <label htmlFor={`ipt-${a.id}`} className="font-mono text-xs text-muted">ip target</label>
                          <div className="flex min-w-0 items-center gap-2">
                            <input id={`ipt-${a.id}`} type="text" defaultValue={a.ip_target_location ?? ''} placeholder="e.g. California or Rocklin, CA" disabled={busy}
                              className={`${field} min-w-0 flex-1`}
                              onBlur={(e) => { const v = e.target.value.trim(); if (v !== (a.ip_target_location ?? '')) void run(() => setIpTarget(a.id, v)); }} />
                            <button type="button" disabled={busy || !!a.ip_check_requested_at} className={`${btn} shrink-0`}
                              onClick={() => void run(() => requestIpCheck(a.id))}>
                              {a.ip_check_requested_at ? 'checking…' : 'Check IP'}
                            </button>
                          </div>
                        </div>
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
                      <div className="mt-3 flex items-center gap-2">
                        <span className="mr-auto font-mono text-xs text-muted">
                          max open orders <span className="text-soft">· {a.open_orders} open now</span>
                        </span>
                        <button
                          type="button"
                          aria-label="Lower the open-orders limit by one"
                          disabled={busy || a.max_pending_orders == null}
                          className="inline-flex h-9 w-9 items-center justify-center border border-edge bg-raised font-mono text-[16px] text-fg disabled:opacity-40"
                          onClick={() => void patch(a.id, { max_pending_orders: Number(a.max_pending_orders) <= 1 ? null : Number(a.max_pending_orders) - 1 })}
                        >
                          −
                        </button>
                        <span className="w-8 text-center font-mono text-[15px] text-fg" title={a.max_pending_orders == null ? 'No limit' : undefined}>{a.max_pending_orders ?? '∞'}</span>
                        <button
                          type="button"
                          aria-label="Raise the open-orders limit by one"
                          disabled={busy}
                          className="inline-flex h-9 w-9 items-center justify-center border border-edge bg-raised font-mono text-[16px] text-fg disabled:opacity-40"
                          onClick={() => void patch(a.id, { max_pending_orders: a.max_pending_orders == null ? 1 : Number(a.max_pending_orders) + 1 })}
                        >
                          +
                        </button>
                      </div>
                    </Panel>
                  </div>

                  <div className="mt-4 border border-line bg-panel">
                    <button
                      type="button"
                      aria-expanded={pwOpen.has(a.id)}
                      onClick={() => setPwOpen((prev) => { const n = new Set(prev); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; })}
                      className="flex w-full items-center gap-2 border-b border-edge bg-raised px-3 py-2 text-left font-mono text-[11px] font-bold uppercase tracking-wider text-muted hover:text-fg"
                    >
                      <span aria-hidden="true" className="w-3 text-[13px]">{pwOpen.has(a.id) ? '▾' : '▸'}</span>
                      passwords
                      <span className="ml-auto font-mono text-[10px] normal-case tracking-normal text-muted">
                        {a.password_set ? 'amazon ✓' : 'amazon —'} · {a.email_password_set ? 'email ✓' : 'email —'}
                      </span>
                    </button>
                    {pwOpen.has(a.id) ? (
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
                    ) : null}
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
        // Avg orders/day is measured from the first order actually placed, not when the account was added.
        const avgPerDay = (a: OpsAccount): number => {
          if (!a.first_order_at) return 0;
          const since = Date.now() - new Date(a.first_order_at).getTime();
          if (!Number.isFinite(since) || since < 0) return 0;
          const days = Math.max(1, Math.ceil(since / 86400000));
          return Number(a.orders_total) / days;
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
            {statsOpen && loss ? (
              <div className="border-t border-line px-2 pb-4 pt-3 sm:px-4">
                <p className="m-0 mb-2 font-mono text-[11px] uppercase tracking-wide text-muted">loss tracking · every account that has ever ordered</p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {([
                    ['Accounts lost', `${loss.accounts_lost} of ${loss.accounts_used}`, loss.account_loss_pct != null ? `${loss.account_loss_pct}% of accounts used` : ''],
                    ['Orders per lost account', loss.orders_per_lost_account != null ? String(loss.orders_per_lost_account) : '—', `${loss.orders_placed} orders placed in all`],
                    ['Chance an order costs an account', loss.loss_chance_per_order_pct != null ? `${loss.loss_chance_per_order_pct}%` : '—', 'accounts lost ÷ orders placed'],
                    ['Orders before a loss', loss.avg_orders_before_loss != null ? String(loss.avg_orders_before_loss) : '—', loss.avg_days_before_loss != null ? `about ${loss.avg_days_before_loss} days after its first order` : ''],
                    ['Amazon cancels', `${loss.amazon_cancels}`, loss.cancel_pct != null ? `${loss.cancel_pct}% of orders placed` : ''],
                    ['Money written off', money(loss.written_off), loss.loss_pct_of_spend != null ? `${loss.loss_pct_of_spend}% of ${money(loss.net_spend)} spent` : ''],
                    ['Loss per order', loss.loss_per_order != null ? money(loss.loss_per_order) : '—', 'written off ÷ orders placed'],
                  ] as [string, string, string][]).map(([label, value, sub]) => (
                    <div key={label} className="border border-line bg-raised px-3 py-2">
                      <div className="font-mono text-[10px] uppercase tracking-wide text-muted">{label}</div>
                      <div className="mt-0.5 font-mono text-[18px] font-bold text-fg">{value}</div>
                      <div className="font-mono text-[10px] text-muted">{sub}</div>
                    </div>
                  ))}
                </div>
                {groupStats && groupStats.groups.length ? (
                  <div className="mt-4">
                    <p className="m-0 mb-2 font-mono text-[11px] uppercase tracking-wide text-muted">
                      A / B test · gift-card size{groupStats.started_at ? ` · since ${new Date(groupStats.started_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}
                    </p>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] border-collapse font-mono text-[12px]">
                        <thead>
                          <tr className="text-left text-[10px] uppercase tracking-wide text-muted">
                            {['Group', 'Accounts', 'Lost', 'Orders', 'Shipped', 'Amazon cancels', 'Problem rate', 'Cards loaded', 'Biggest card', 'Written off'].map((h) => (
                              <th key={h} className="border-b border-line px-2 py-1.5 font-normal">{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {groupStats.groups.map((g) => (
                            <tr key={g.grp} title={GROUP_RULES[g.grp]}>
                              <td className="border-b border-line px-2 py-1.5 font-bold text-fg">{g.grp}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.accounts}</td>
                              <td className={`border-b border-line px-2 py-1.5 ${g.lost ? 'text-bad' : 'text-fg'}`}>{g.lost}{g.accounts ? ` · ${Math.round((100 * g.lost) / g.accounts)}%` : ''}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.orders}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.shipped}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.cancels}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.orders ? `${(Math.round((1000 * (g.cancels + g.lost)) / g.orders) / 10).toFixed(1)}%` : '—'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.loads} · {money(g.loaded)}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{g.biggest ? money(g.biggest) : '—'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{money(g.written_off)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <p className="m-0 mt-1.5 font-mono text-[10px] text-muted">A: normal card limits. B: cards up to $50. Both: one order and one card load per account per day. Problem rate = (Amazon cancels + accounts lost) ÷ orders.</p>
                    {groupStats.daily && groupStats.daily.length ? (
                      <div className="mt-2 overflow-x-auto">
                        <table className="w-full min-w-[420px] border-collapse font-mono text-[12px]">
                          <thead>
                            <tr className="text-left text-[10px] uppercase tracking-wide text-muted">
                              {['Day', 'Group', 'Orders', 'Amazon cancels', 'Accounts lost'].map((h) => (
                                <th key={h} className="border-b border-line px-2 py-1.5 font-normal">{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {groupStats.daily.map((d) => (
                              <tr key={`${d.day}${d.grp}`}>
                                <td className="border-b border-line px-2 py-1.5 text-fg">{d.day}</td>
                                <td className="border-b border-line px-2 py-1.5 font-bold text-fg">{d.grp}</td>
                                <td className="border-b border-line px-2 py-1.5 text-fg">{d.orders}</td>
                                <td className="border-b border-line px-2 py-1.5 text-fg">{d.cancels}</td>
                                <td className={`border-b border-line px-2 py-1.5 ${d.accounts_lost ? 'text-bad' : 'text-fg'}`}>{d.accounts_lost}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {groupStats && groupStats.before_loss.length ? (
                  <div className="mt-4">
                    <p className="m-0 mb-2 font-mono text-[11px] uppercase tracking-wide text-muted">what happened before each lost account · the 24 hours before Amazon locked it</p>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] border-collapse font-mono text-[12px]">
                        <thead>
                          <tr className="text-left text-[10px] uppercase tracking-wide text-muted">
                            {['Account', 'Group', 'Lost', 'Orders in all', 'Orders in 24h', 'Cards in 24h', 'Biggest card', 'Card to last order', 'Longest time offline (3 days)', 'IPs used (3 days)', 'IP cities', 'IP carriers', 'Other accounts on the same IPs'].map((h) => (
                              <th key={h} className="border-b border-line px-2 py-1.5 font-normal">{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {groupStats.before_loss.map((l) => (
                            <tr key={l.label}>
                              <td className="border-b border-line px-2 py-1.5 font-bold text-fg">{l.label}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.grp ?? 'before the test'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.lost_at ? new Date(l.lost_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.orders_total}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.orders_24h}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.loads_24h} · {money(l.loaded_24h)}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.biggest_24h ? money(l.biggest_24h) : '—'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.mins_load_to_last_order == null ? '—' : l.mins_load_to_last_order < 90 ? `${l.mins_load_to_last_order} min` : `${Math.round(l.mins_load_to_last_order / 60)} h`}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.longest_gap_h == null ? '—' : `${l.longest_gap_h} h`}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.ips_72h ? l.ips_72h : '—'}</td>
                              <td className={`border-b border-line px-2 py-1.5 ${(l.cities_72h ?? '').includes('→') ? 'text-bad' : 'text-fg'}`}>{l.cities_72h || 'not recorded'}</td>
                              <td className={`border-b border-line px-2 py-1.5 ${(l.carriers_72h ?? '').includes('→') ? 'text-bad' : 'text-fg'}`}>{l.carriers_72h || 'not recorded'}</td>
                              <td className="border-b border-line px-2 py-1.5 text-fg">{l.ips_72h ? (l.accounts_sharing_ip ?? 0) : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
                {loss.lost.length ? (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full min-w-[640px] border-collapse">
                      <thead>
                        <tr>
                          <th className={DS_TH}><span className={DS_TH_INNER}>Lost account</span></th>
                          <th className={DS_TH}><span className={DS_TH_INNER}>Lost on</span></th>
                          <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Orders first</span></th>
                          <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Days ordering</span></th>
                          <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Amazon cancels</span></th>
                          <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Written off</span></th>
                          <th className={DS_TH}><span className={DS_TH_INNER}>What Amazon said</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        {loss.lost.map((l) => (
                          <tr key={l.label}>
                            <td className="border-b border-r border-line px-2.5 py-2 font-mono text-[12px] font-bold text-fg">{l.label}</td>
                            <td className="border-b border-r border-line px-2.5 py-2 font-mono text-[12px] text-soft">{l.lost_at ? new Date(l.lost_at).toLocaleDateString() : '—'}</td>
                            <td className="border-b border-r border-line px-2.5 py-2 text-right font-mono text-[12px] text-soft">{l.orders}</td>
                            <td className="border-b border-r border-line px-2.5 py-2 text-right font-mono text-[12px] text-soft">{l.days ?? '—'}</td>
                            <td className="border-b border-r border-line px-2.5 py-2 text-right font-mono text-[12px] text-soft">{l.cancels}</td>
                            <td className="border-b border-r border-line px-2.5 py-2 text-right font-mono text-[12px] text-soft">{money(l.written_off)}</td>
                            <td className="border-b border-line px-2.5 py-2 font-mono text-[11px] text-muted">{l.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </div>
            ) : null}
            {statsOpen ? (
              live.length === 0 ? (
                <p className="px-4 pb-4 font-mono text-[13px] text-muted">No active accounts yet.</p>
              ) : (
                <div className="overflow-x-auto px-2 pb-3 sm:px-4">
                  <table className="w-full min-w-[760px] border-collapse">
                    <thead>
                      <tr>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Account</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Email</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Tier</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Avg orders/day</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Total orders</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Total spent</span></th>
                        <th className={DS_TH}><span className={`${DS_TH_INNER} text-right`}>Returns</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Added (login)</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>First order</span></th>
                        <th className={DS_TH}><span className={DS_TH_INNER}>Last order</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.map((a) => {
                        const d = ageDays(a);
                        return (
                          <tr key={a.id} className="bg-ink even:bg-panel/40 hover:bg-raised">
                            <td className={`${DS_TD} font-mono font-medium text-fg`}>{a.label}</td>
                            <td className={`${DS_TD} font-mono text-muted`}>{a.login_email ?? '—'}</td>
                            <td className={DS_TD}>
                              {(() => { const ti = tierInfo(a); const next = TIER_NEXT[a.tier ?? 0];
                                return <span className={`${CHIP} ${statusChipClasses(ti.tone)}`} title={next != null ? `${a.clean_orders ?? 0} / ${next} to next tier` : 'top tier'}>{ti.label}{next != null ? <span className="ml-1 text-muted">{a.clean_orders ?? 0}/{next}</span> : null}</span>; })()}
                            </td>
                            <td className={`${DS_TD} text-right font-mono text-fg`}>{avgPerDay(a).toFixed(1)}</td>
                            <td className={`${DS_TD} text-right font-mono text-fg`}>{a.orders_total}</td>
                            <td className={`${DS_TD} text-right font-mono text-fg`}>{money(Number(a.spent_total))}</td>
                            <td className={`${DS_TD} text-right font-mono`}>
                              {Number(a.returns_total ?? 0) === 0 ? <span className="text-muted">0</span> : (
                                <>
                                  <span className="text-fg">{a.returns_total}</span>
                                  {Number(a.returns_open ?? 0) > 0 ? <span className="text-warn"> · {a.returns_open} open</span> : null}
                                </>
                              )}
                            </td>
                            <td className={`${DS_TD} font-mono text-muted`}>
                              {a.warmup_started_at ? new Date(a.warmup_started_at).toLocaleDateString() : '—'}
                              {d !== null ? ` · ${d}d` : ''}
                            </td>
                            <td className={`${DS_TD} font-mono text-muted`}>
                              {a.first_order_at ? new Date(a.first_order_at).toLocaleDateString() : '—'}
                            </td>
                            <td className={`${DS_TD} font-mono text-muted`}>
                              {a.last_order_at ? new Date(a.last_order_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td className={`${DS_TD} font-mono font-medium text-muted`}>{live.length} accounts</td>
                        <td className={DS_TD} />
                        <td className={DS_TD} />
                        <td className={DS_TD} />
                        <td className={`${DS_TD} text-right font-mono text-fg`}>{totalOrders}</td>
                        <td className={`${DS_TD} text-right font-mono text-fg`}>{money(totalSpent)}</td>
                        <td className={`${DS_TD} text-right font-mono text-fg`}>{totalReturns}</td>
                        <td className={DS_TD} />
                        <td className={DS_TD} />
                        <td className={DS_TD} />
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
