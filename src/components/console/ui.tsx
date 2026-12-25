import type { ReactNode } from 'react';

// ---------------------------------------------------------------------------------------------
// Controls. Two sizes, one look: the regular size for forms and windows, the compact size for
// toolbars and rows. Hover, press, focus and the transition all come from globals.css, so every
// button in the app behaves the same whether or not it uses one of these.
//   regular: 44px tall on phones (a comfortable tap), 40px from tablets up
//   compact: 32px tall
// ---------------------------------------------------------------------------------------------
const CTL = 'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-ctl border leading-none disabled:cursor-not-allowed';
const REG = 'min-h-[44px] px-4 text-[13px] md:min-h-[40px]';
const CMP = 'min-h-[32px] px-3 font-mono text-[12px]';
const NEUTRAL = 'border-edge bg-raised hover:border-muted/60 hover:bg-chip disabled:opacity-40';
const ACCENT = 'border-accent bg-accent font-semibold text-onaccent disabled:opacity-50';
const DANGER = 'border-dangerline bg-raised text-bad hover:bg-dangerbg disabled:opacity-40';

export const btn = `${CTL} ${REG} ${NEUTRAL} font-medium text-fg`;
export const btnAccent = `${CTL} ${REG} ${ACCENT} md:px-5`;
export const btnDanger = `${CTL} ${REG} ${DANGER} font-medium`;
export const field = 'h-11 w-full rounded-ctl border border-edge bg-ink px-3 text-[13px] text-fg md:h-10';
// Compact buttons for toolbars and datasheet rows.
export const btnSq = `${CTL} ${CMP} ${NEUTRAL} text-soft hover:text-fg`;
export const btnAccentSq = `${CTL} ${CMP} ${ACCENT} md:px-3.5`;
export const btnDangerSq = `${CTL} ${CMP} ${DANGER}`;
// The smallest button: actions that sit inside a table row.
export const btnRow = `${CTL} min-h-[26px] px-2 font-mono text-[11px] ${NEUTRAL} text-soft hover:text-fg`;
export const btnRowDanger = `${CTL} min-h-[26px] px-2 font-mono text-[11px] ${DANGER}`;
// An outlined accent button: the same weight as a neutral one, but it fills with the accent on hover.
export const btnOutlineSq = `${CTL} ${CMP} border-accent bg-raised text-accent hover:bg-accent hover:text-onaccent disabled:opacity-40`;
// Square icon buttons (arrows, plus and minus).
export const btnIcon = `${CTL} h-8 w-8 ${NEUTRAL} text-[13px] text-muted hover:text-fg`;
export const btnIconLg = `${CTL} h-9 w-9 ${NEUTRAL} font-mono text-[16px] text-fg`;
// The tiny buttons that sit beside a value inside a cell.
export const btnMicroBase = `${CTL} min-h-[22px] px-2 font-mono text-[10px] ${NEUTRAL}`;
export const btnMicro = `${btnMicroBase} text-muted hover:text-fg`;
export const btnMicroAccent = `${CTL} min-h-[22px] px-2 font-mono text-[10px] ${ACCENT}`;
export const btnMicroDanger = `${CTL} min-h-[22px] px-2 font-mono text-[10px] ${DANGER}`;
// A tab in a tab row. The underline and text color come from the screen, since they follow the selected tab.
export const tabBtn = '-mb-px inline-flex min-h-[44px] shrink-0 items-center gap-2 border-b-2 bg-transparent px-3 text-[13px] font-medium sm:px-3.5 md:min-h-[40px]';
export const btnTextDanger = 'inline-flex min-h-[32px] items-center rounded-ctl bg-transparent px-2 font-mono text-[12px] text-bad hover:underline disabled:opacity-40';
// A plain text button (close, cancel) with no box around it.
export const btnText = 'inline-flex min-h-[32px] items-center rounded-ctl bg-transparent px-2 font-mono text-[12px] text-muted hover:text-fg';
export const label = 'mb-1.5 block text-[13px] font-medium text-soft';
export const th = 'px-3.5 py-2 text-left text-[11px] font-bold uppercase tracking-wider text-muted';
export const td = 'px-3.5 py-2.5 align-middle';
// Square, sunken field for Access-style header bars.
export const fieldSq = 'h-8 w-full rounded-ctl border border-edge bg-ink px-2.5 text-[12px] text-fg';

export type HeadStat = { label: string; value: string; hint?: string; tone?: 'good' | 'bad' | 'warn' | 'accent' };

// Universal status chip (the Funding card style): square, bordered, tinted bg, bold uppercase.
export const CHIP = 'inline-block whitespace-nowrap border px-2 py-0.5 font-mono text-[10px] font-bold uppercase leading-[14px]';
export type ChipTone = 'good' | 'warn' | 'bad' | 'accent' | 'muted' | 'violet' | 'pink';
export function statusChipClasses(tone: ChipTone): string {
  switch (tone) {
    case 'good':
      return 'border-good/45 bg-good/10 text-good';
    case 'warn':
      return 'border-warn/45 bg-warn/10 text-warn';
    case 'bad':
      return 'border-bad/45 bg-bad/10 text-bad';
    case 'accent':
      return 'border-accent/45 bg-accent/10 text-accent';
    case 'violet':
      return 'border-violet/45 bg-violet/10 text-violet';
    case 'pink':
      return 'border-pink/45 bg-pink/10 text-pink';
    default:
      return 'border-line bg-raised text-muted';
  }
}

// Gift-card status tag colors: new=green, assigned=blue, used/spent=grey, lost=red.
export function cardStatusClasses(status: string): string {
  switch (status) {
    case 'new':
      return 'border-good/45 bg-good/10 text-good';
    case 'assigned':
      return 'border-accent/45 bg-accent/10 text-accent';
    case 'used':
      return 'border-muted/45 bg-muted/10 text-muted';
    case 'lost':
      return 'border-bad/45 bg-bad/10 text-bad';
    case 'paused':
      return 'border-warn/60 bg-warn/15 text-warn';
    default:
      return 'border-line bg-raised text-soft';
  }
}

// Ledger event tag colors: assigned=blue, spent=grey, refunded=green, hold=amber, loss=red.
export function ledgerKindClasses(kind: string): string {
  switch (kind) {
    case 'assigned':
      return 'border-accent/45 bg-accent/10 text-accent';
    case 'spent':
      return 'border-muted/45 bg-muted/10 text-muted';
    case 'refunded':
      return 'border-good/45 bg-good/10 text-good';
    case 'hold':
      return 'border-warn/45 bg-warn/10 text-warn';
    case 'loss':
      return 'border-bad/45 bg-bad/10 text-bad';
    default:
      return 'border-line bg-raised text-soft';
  }
}

// Access-style page header: a bordered box with a raised title bar and a gridlined row of stat cells.
// Shared across pages so title and stat sizing stay identical everywhere it's used.
export function AccessHead({
  title,
  meta,
  stats,
  children,
}: {
  title: string;
  meta?: string;
  stats: HeadStat[];
  children?: ReactNode;
}) {
  return (
    <div className="mb-4 border border-line bg-panel">
      <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-edge bg-raised px-4 py-2 sm:gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-display text-[20px] font-bold leading-none tracking-tight text-fg sm:text-[22px]">{title}</h1>
          {meta ? <span className="font-mono text-[11px] text-muted">{meta}</span> : null}
        </div>
        {children}
      </div>
      <div className="grid gap-px bg-line [grid-template-columns:repeat(auto-fit,minmax(150px,1fr))]">
        {stats.map((st) => {
          const color =
            st.tone === 'good' ? 'text-good' : st.tone === 'bad' ? 'text-bad' : st.tone === 'warn' ? 'text-warn' : st.tone === 'accent' ? 'text-accent' : '';
          return (
            <div key={st.label} className="bg-panel px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-muted">{st.label}</div>
              <div className={`mt-1 font-display text-[22px] font-semibold leading-none tracking-tight ${color}`}>{st.value}</div>
              {st.hint ? <div className="mt-1 text-[11px] text-muted">{st.hint}</div> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PageHead({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 sm:mb-5 sm:gap-4">
      <div>
        <h1 className="font-display text-[22px] font-bold leading-none tracking-tight sm:text-[24px]">{title}</h1>
        {hint ? <p className="mt-1 text-[13px] text-muted">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, right, children }: { title?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden border border-line bg-panel">
      {title ? (
        <div className="flex min-h-[40px] items-center justify-between gap-3 border-b border-edge bg-raised px-4 py-2">
          <div className="min-w-0 truncate font-mono text-[12px] text-muted">{title}</div>
          {right}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Tile({ label: l, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'good' | 'bad' | 'warn' | 'accent' }) {
  const color =
    tone === 'good' ? 'text-good' : tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : tone === 'accent' ? 'text-accent' : '';
  return (
    <div className="flex-1 basis-[calc(50%-0.5rem)] border border-line bg-panel px-4 py-3 sm:basis-44">
      <div className="text-[11px] font-bold uppercase tracking-wider text-muted">{l}</div>
      <div className={`mt-1 font-display text-[22px] font-semibold leading-none tracking-tight sm:text-[26px] ${color}`}>{value}</div>
      {hint ? <div className="mt-1.5 text-[11px] text-muted">{hint}</div> : null}
    </div>
  );
}

export function Dot({ color }: { color: string }) {
  return <span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />;
}

export function Badge({ children }: { children: ReactNode }) {
  return <span className="inline-flex min-w-[24px] shrink-0 items-center justify-center rounded-full bg-good/15 px-2 py-0.5 font-mono text-[11px] font-semibold leading-none text-good">{children}</span>;
}

export function ErrorNote({ message }: { message: string }) {
  if (!message) return null;
  return (
    <div role="alert" className="mb-4 rounded-ctl border border-dangerline bg-dangerbg px-3.5 py-2.5 text-[13px] leading-snug text-bad">
      {message}
    </div>
  );
}

export function when(iso: string | null | undefined): string {
  if (!iso) return 'never';
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const TONE = {
  good: 'rgb(var(--good))',
  bad: 'rgb(var(--bad))',
  warn: 'rgb(var(--warn))',
  muted: 'rgb(var(--muted))',
  accent: 'rgb(var(--accent))',
};

export function sessionTone(state: string): string {
  if (state === 'signed_in') return TONE.good;
  if (state === 'locked') return TONE.bad;
  if (state === 'needs_sign_in' || state === 'verification') return TONE.warn;
  return TONE.muted;
}

export function sessionLabel(state: string): string {
  if (state === 'signed_in') return 'signed in';
  if (state === 'needs_sign_in') return 'needs sign-in';
  if (state === 'verification') return 'verification requested';
  if (state === 'locked') return 'locked';
  return 'not checked yet';
}
