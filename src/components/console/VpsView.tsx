'use client';

import { Fragment, useState } from 'react';
import { deleteBox, rotateBoxToken, serverPower, setBoxState, syncContabo, type Result } from '@/app/(console)/actions';
import { timeAgo } from '@/lib/format';
import type { BoxState, OpsBox, OpsBoxes } from '@/lib/types';
import { AccessHead, Badge, btnSq as btn, btnAccentSq as btnAccent, btnDangerSq as btnDanger, Card, CHIP, type ChipTone, Dot, ErrorNote, type HeadStat, sessionLabel, sessionTone, statusChipClasses, TONE } from './ui';
import { usePaged } from './Pager';
import { useLive, useNow } from './useLive';

function connTone(b: OpsBox): string {
  if (b.connection === 'online') return b.desired_state === 'run' ? TONE.good : TONE.warn;
  if (b.connection === 'offline') return TONE.bad;
  return TONE.muted;
}

function connText(b: OpsBox): string {
  if (b.connection === 'never') return 'box.waiting_for_first_connection';
  if (b.connection === 'offline') return 'box.not_connecting';
  if (b.desired_state === 'pause') return 'box.paused';
  if (b.desired_state === 'drain') return 'box.draining';
  return 'box.online';
}

function serverTone(status: string | null): string {
  if (status === 'running') return TONE.good;
  if (status === 'stopped' || status === 'error' || status === 'gone') return TONE.bad;
  if (!status) return TONE.muted;
  return TONE.warn;
}

// One plain status word per box for the row, worst-first so a problem never hides behind "online".
function boxStatus(b: OpsBox): { text: string; tone: ChipTone } {
  if (b.server_status === 'gone') return { text: 'Server gone', tone: 'bad' };
  if (b.server_status === 'stopped') return { text: 'Server off', tone: 'bad' };
  if (b.server_status === 'error') return { text: 'Server error', tone: 'bad' };
  if (b.connection === 'never') return { text: 'Never connected', tone: 'muted' };
  if (b.connection === 'offline') return { text: 'Offline', tone: 'bad' };
  if (b.desired_state === 'pause') return { text: 'Paused', tone: 'warn' };
  if (b.desired_state === 'drain') return { text: 'Draining', tone: 'warn' };
  return { text: 'Online', tone: 'good' };
}

function specs(b: OpsBox): string {
  const parts = [
    b.server_cpu ? `${b.server_cpu} cores` : null,
    b.server_ram_mb ? `${Math.round(b.server_ram_mb / 1024)} GB RAM` : null,
    b.server_disk_mb ? `${Math.round(b.server_disk_mb / 1024)} GB disk` : null,
  ].filter(Boolean);
  return parts.join(' / ');
}

// Boxes always install from the public address, whichever address the console is open on.
const SITE_URL = 'https://dicedrop.vercel.app';

// Datasheet cell classes — copied verbatim from the Orders / Accounts tables so the VPS grid matches them.
const DS_TH = 'sticky top-0 z-[1] bg-panel p-0';
const DS_TH_INNER =
  'block px-2.5 py-2 text-left text-[11px] font-bold text-soft bg-panel border-r border-line border-b border-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';
const DS_TD = 'px-2.5 h-11 border-b border-line border-r border-divider text-[12px] align-middle';
const CHIP_COLOR: Record<ChipTone, string> = { good: TONE.good, warn: TONE.warn, bad: TONE.bad, accent: TONE.accent, muted: TONE.muted, violet: 'rgb(var(--violet))', pink: 'rgb(var(--pink))' };

export function VpsView({ initial, initialError, perBox = 5 }: { initial: OpsBoxes; initialError: string; perBox?: number }) {
  const { data, error, setError, refresh } = useLive<OpsBoxes>('dd_ops_boxes', undefined, initial, initialError, 5000);
  const { shown: shownBoxes, pager } = usePaged(data.boxes);
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<{ box: string; value: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const installCommand = (value: string) =>
    `curl -fsSL ${SITE_URL}/dd/install.sh | sudo bash -s -- ${value}`;
  const [open, setOpen] = useState('');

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

  const online = data.boxes.filter((b) => b.connection === 'online').length;
  const working = data.boxes.reduce((sum, b) => sum + b.working.length, 0);
  const placedToday = data.boxes.reduce((sum, b) => sum + Number(b.placed_today), 0);
  // "Dead" = the host says the server is gone/stopped/errored. These keep checking in like they're fine,
  // so they need to be surfaced loudly — a dead box silently swallows any order routed to it.
  const deadBoxes = data.boxes.filter((b) => b.server_status === 'gone' || b.server_status === 'error' || b.server_status === 'stopped').length;

  const stateButton = (b: OpsBox, state: BoxState, text: string) => (
    <button type="button" disabled={busy || b.desired_state === state} className={btn} onClick={() => void run(() => setBoxState(b.id, state))}>
      {text}
    </button>
  );

  return (
    <>
      <AccessHead
        title="VPS"
        meta={`${online} of ${data.boxes.length} online`}
        stats={[
          { label: 'Boxes online', value: `${online} / ${data.boxes.length}`, tone: data.boxes.length > 0 && online === data.boxes.length ? 'good' : online < data.boxes.length ? 'warn' : undefined },
          ...((deadBoxes > 0 ? [{ label: 'Dead boxes', value: String(deadBoxes), tone: 'bad', hint: 'host gone/down' }] : []) as HeadStat[]),
          { label: 'Ordering now', value: String(working), hint: 'in checkout' },
          { label: 'Waiting in line', value: String(data.pending_total), tone: 'accent', hint: 'pending orders' },
          { label: 'Placed today', value: String(placedToday) },
        ]}
      >
        {data.contabo?.connected ? (
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <span className="font-mono text-[11px] text-muted">
              synced {data.contabo.last_sync_at && now ? timeAgo(data.contabo.last_sync_at, now) : 'never'}
            </span>
            <button type="button" disabled={busy} className={btn} onClick={() => void run(() => syncContabo())}>
              Sync servers
            </button>
          </div>
        ) : null}
      </AccessHead>
      {data.contabo?.connected && data.contabo.last_sync_error ? <ErrorNote message={`Contabo sync: ${data.contabo.last_sync_error}`} /> : null}
      <ErrorNote message={error} />


      {data.boxes.length === 0 ? (
        <Card>
          <div className="px-5 py-12 text-center font-mono text-[13px] text-muted">
            no boxes yet. connect contabo under settings to import your servers.
          </div>
        </Card>
      ) : null}

      {data.boxes.length > 0 ? (
      <Card title="GET /vps" right={<Badge>{data.boxes.length}</Badge>}>
        <div className="overflow-x-auto border-t border-line bg-ink shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
          <table className="w-full min-w-[920px] border-separate border-spacing-0">
            <thead>
              <tr>
                <th className={DS_TH}><span className={DS_TH_INNER}>Box</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Issuer</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Status</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Last seen</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Accounts</span></th>
                <th className={DS_TH}><span className={DS_TH_INNER}>Activity</span></th>
              </tr>
            </thead>
            <tbody>
        {shownBoxes.map((b) => {
          const isOpen = open === b.id;
          const attention = b.accounts.filter((x) => x.status === 'locked' || x.session_state === 'needs_sign_in' || x.session_state === 'verification' || x.session_state === 'locked').length;
          const problem = Boolean(b.last_error || b.server_error) || attention > 0 || b.working.some((w) => w.stuck)
            || b.server_status === 'gone' || b.server_status === 'error' || b.server_status === 'stopped';
          const st = boxStatus(b);
          const ready = b.accounts.filter((a) => a.session_state === 'signed_in' && a.status === 'active').length;
          return (
          <Fragment key={b.id}>
            <tr className="cursor-pointer bg-ink even:bg-panel/40 hover:bg-raised" onClick={() => setOpen(isOpen ? '' : b.id)}>
              <td className={DS_TD}>
                <span className="flex items-center gap-2">
                  <span aria-hidden="true" className="w-3 shrink-0 font-mono text-[11px] text-muted">{isOpen ? '▾' : '▸'}</span>
                  <Dot color={CHIP_COLOR[st.tone]} />
                  <span className="shrink-0 font-mono text-[13px] font-medium text-fg">{b.name}</span>
                </span>
              </td>
              <td className={`${DS_TD} font-mono text-muted`}>{b.provider ?? '—'}</td>
              <td className={DS_TD}>
                <span className="inline-flex items-center gap-1.5">
                  <span className={`${CHIP} ${statusChipClasses(st.tone)}`}>{st.text}</span>
                  {problem && st.tone !== 'bad' ? <span className={`${CHIP} ${statusChipClasses('warn')}`}>attention</span> : null}
                </span>
              </td>
              <td className={`${DS_TD} whitespace-nowrap font-mono text-muted`}>{b.last_heartbeat && now ? timeAgo(b.last_heartbeat, now) : 'never'}</td>
              <td className={`${DS_TD} whitespace-nowrap font-mono text-muted`}>{b.accounts.length} · {ready} ready</td>
              <td className={`${DS_TD} whitespace-nowrap font-mono text-muted`}>{b.working.length > 0 ? `placing ${b.working.length}` : 'idle'} · {b.placed_today} today</td>
            </tr>

            {isOpen ? (
            <tr>
              <td colSpan={6} className="border-b border-line bg-raised/30 p-0">
            <div className="bg-raised/40">
            <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
              <div className="flex items-start gap-3.5">
                <span className="mt-[7px]">
                  <Dot color={connTone(b)} />
                </span>
                <div>
                  <div className="font-mono text-[15px]">{connText(b)}</div>
                  <div className="mt-0.5 font-mono text-xs text-muted">
                    {[
                      b.last_heartbeat && now ? `heartbeat ${timeAgo(b.last_heartbeat, now)}` : 'no heartbeat yet',
                      b.worker_version ? `worker v${b.worker_version}` : null,
                      b.hostname,
                      b.reported_state ? `reports ${b.reported_state}` : null,
                      b.token_prefix ? `${b.token_prefix}…` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  {b.last_error ? (
                    <div className="mt-1 text-[13px] text-bad">
                      {b.last_error}
                      {b.last_error_at && now ? <span className="text-muted"> · {timeAgo(b.last_error_at, now)}</span> : null}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {stateButton(b, 'run', 'Run')}
                {stateButton(b, 'pause', 'Pause')}
                {stateButton(b, 'drain', 'Drain')}
                <button
                  type="button"
                  disabled={busy}
                  className={btn}
                  onClick={async () => {
                    if (b.has_token && !window.confirm(`Make a new install command for ${b.name}? If this box is already installed, it will need to be installed again.`)) return;
                    const result = await run(() => rotateBoxToken(b.id));
                    if (result?.ok && result.secret) setToken({ box: b.name, value: result.secret });
                  }}
                >
                  Install command
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={btnDanger}
                  onClick={() => {
                    const note = b.provider_instance_id
                      ? 'The Contabo server itself keeps running; it is just left out of DiceDrop. You can bring it back from Settings.'
                      : 'This cannot be undone.';
                    if (!window.confirm(`Remove ${b.name}? Its accounts become unassigned. ${note}`)) return;
                    void run(() => deleteBox(b.id));
                  }}
                >
                  Remove
                </button>
              </div>
              {token && token.box === b.name ? (
        <div role="status" className="mt-4 overflow-hidden rounded-2xl border border-accent/50 bg-panel">
          <div className="flex items-center justify-between gap-3 border-b border-line bg-raised px-5 py-3">
            <div className="font-mono text-[13px] text-muted">install {token.box}</div>
            <button type="button" className="min-h-[44px] bg-transparent px-2 font-mono text-[13px] text-muted hover:text-fg" onClick={() => setToken(null)}>
              close
            </button>
          </div>
          <div className="px-5 py-4">
            <code className="block break-all rounded-[10px] border border-edge bg-raised px-3.5 py-3 font-mono text-[13px] text-fg">{installCommand(token.value)}</code>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={btnAccent}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(installCommand(token.value));
                    setCopiedCmd(true);
                    setTimeout(() => setCopiedCmd(false), 1500);
                  } catch {
                    // Clipboard is unavailable; the command is on screen to select by hand.
                  }
                }}
              >
                {copiedCmd ? 'Copied' : 'Copy command'}
              </button>
              <span className="font-mono text-xs text-muted">shown once · paste into the box as root</span>
            </div>
          </div>
        </div>
      ) : null}
            </div>

            {b.provider_instance_id ? (
              <div className="flex flex-wrap items-center justify-between gap-4 border-t border-divider px-5 py-3">
                <div className="flex items-start gap-3.5">
                  <span className="mt-[7px]">
                    <Dot color={serverTone(b.server_status)} />
                  </span>
                  <div>
                    <div className="font-mono text-[15px]">server.{b.server_status ?? 'unknown'}</div>
                    <div className="mt-0.5 font-mono text-xs text-muted">
                      {[b.provider, b.server_ip, b.server_region, specs(b), b.server_product].filter(Boolean).join(' · ')}
                    </div>
                    {b.server_error ? <div className="mt-1 text-[13px] text-bad">{b.server_error}</div> : null}
                    {b.last_action ? (
                      <div className="mt-0.5 font-mono text-xs text-muted">
                        last: {b.last_action.type} by {b.last_action.actor.replace('user:', '')}
                        {now ? ` · ${timeAgo(b.last_action.created_at, now)}` : ''}
                      </div>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy || b.server_status === 'running'} className={btn} onClick={() => void run(() => serverPower(b.id, 'start'))}>
                    Start
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className={btn}
                    onClick={() => {
                      if (!window.confirm(`Restart the server ${b.name}? Any order it is placing right now will be interrupted.`)) return;
                      void run(() => serverPower(b.id, 'restart'));
                    }}
                  >
                    Restart
                  </button>
                  <button
                    type="button"
                    disabled={busy || b.server_status === 'stopped'}
                    className={btnDanger}
                    onClick={() => {
                      if (!window.confirm(`Shut down the server ${b.name}? It stays off until you start it again.`)) return;
                      void run(() => serverPower(b.id, 'shutdown'));
                    }}
                  >
                    Shut down
                  </button>
                </div>
              </div>
            ) : null}

            <div className="border-t border-divider px-5 py-3">
              <div className="mb-2 font-mono text-xs text-muted">working on</div>
              {b.working.length === 0 ? (
                <div className="font-mono text-[13px] text-muted">idle</div>
              ) : (
                b.working.map((w) => (
                  <div key={w.id} className="flex flex-wrap items-baseline gap-x-3 py-0.5 font-mono text-[13px]">
                    <span>{w.order_number}</span>
                    <span className="text-muted">{w.account_label ?? ''}</span>
                    <span className="text-muted">{now ? timeAgo(w.claimed_at, now) : ''}</span>
                    {w.stuck ? <span className="text-warn">stuck</span> : null}
                  </div>
                ))
              )}
            </div>

            <div className="border-t border-divider px-5 py-3">
              <div className="mb-2 font-mono text-xs text-muted">accounts on this box ({b.accounts.length} / {perBox} cap)</div>
              {b.accounts.length === 0 ? (
                <div className="font-mono text-[13px] text-muted">none assigned. assign accounts on the accounts page.</div>
              ) : (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-x-6 gap-y-2">
                  {b.accounts.map((a) => (
                    <div key={a.id} className="flex items-start gap-2.5">
                      <span className="mt-[6px]">
                        <Dot color={a.status === 'paused' ? TONE.muted : a.status === 'locked' ? TONE.bad : sessionTone(a.session_state)} />
                      </span>
                      <div className="min-w-0">
                        <div className="font-mono text-[13px]">
                          {a.label}{' '}
                          <span className="text-muted">
                            {a.orders_today}/{a.daily_order_cap}
                          </span>
                        </div>
                        <div className="text-xs text-muted">{a.status === 'paused' ? 'paused' : a.status === 'locked' ? 'locked' : sessionLabel(a.session_state)}</div>
                        {a.last_error ? <div className="text-xs text-bad">{a.last_error}</div> : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </div>
              </td>
            </tr>
            ) : null}
          </Fragment>
          );
        })}
            </tbody>
          </table>
        </div>
        {pager}
      </Card>
      ) : null}
    </>
  );
}
