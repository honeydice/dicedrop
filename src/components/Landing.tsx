import Link from 'next/link';
import { WaitlistModal } from '@/components/WaitlistModal';

/** Public coming-soon homepage at '/'. Operators see a Dashboard button back to the console. */
export function Landing({ isOperator }: { isOperator: boolean }) {
  return (
    <div className="ddhome">
      <style>{CSS}</style>

      <nav className="nav">
        <div className="wrap nav-in">
          <a className="brand" href="#top">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="DiceDrop" width={30} height={30} />
            <span className="wm">Dice<span className="d">Drop</span></span>
          </a>
          <div className="nav-right">
            {isOperator ? (
              <>
                <Link className="btn-link" href="/docs">Docs</Link>
                <Link className="btn btn-ghost" href="/dashboard">Dashboard &rarr;</Link>
              </>
            ) : (
              <Link className="btn-link" href="/login">Sign in</Link>
            )}
          </div>
        </div>
      </nav>

      <header className="hero" id="top">
        <div className="wrap">
          <span className="pill"><span className="dot" />Managed Orders Infrastructure</span>

          <div className="wordmark" aria-label="DiceDrop">
            <span className="lx">Dice</span>
            <span className="drop" aria-hidden="true">
              <span className="lx d0">D</span><span className="droplet" />
              <span className="lx d1">r</span><span className="lx d2">o</span><span className="lx d3">p</span>
            </span>
          </div>

          <h1>Fulfillment automation for your store.</h1>
          <p className="sub">
            A sale comes in, and DiceDrop fulfills it &mdash; placed, tracked, and delivered to your
            customer. No tabs, no copy-paste, no missed orders.
          </p>

          <div className="cta-row">
            <WaitlistModal />
          </div>
          <div className="micro">Join the waitlist &middot; We&rsquo;ll onboard your stores at launch</div>

          <div className="points">
            <div className="pt">
              <div className="n">Orders fulfilled for you</div>
              <p>Every sale is placed automatically within minutes &mdash; nothing to click, nothing to chase.</p>
            </div>
            <div className="pt">
              <div className="n">Tracked to the doorstep</div>
              <p>Live tracking syncs back to your store, with delivery proof archived on every order.</p>
            </div>
            <div className="pt">
              <div className="n">One simple connection</div>
              <p>Link your store once and orders start flowing &mdash; the whole fulfillment step, handled.</p>
            </div>
          </div>
        </div>
      </header>

      <footer>
        <div className="wrap foot">
          <a className="brand" href="#top">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="DiceDrop" width={26} height={26} />
            <span className="wm">Dice<span style={{ color: 'var(--accent)' }}>Drop</span></span>
          </a>
          <div className="links">
            {isOperator ? (
              <>
                <Link href="/docs">Docs</Link>
                <Link href="/dashboard">Dashboard</Link>
              </>
            ) : (
              <Link href="/login">Sign in</Link>
            )}
          </div>
          <small>&copy; 2026 DiceDrop. All rights reserved.</small>
        </div>
      </footer>
    </div>
  );
}

const CSS = `
.ddhome{
  --ink:#0a0e13; --ink2:#0c1118; --panel:#111823; --raised:#161d28; --line:#1f2733; --edge:#2b3442;
  --fg:#e9eef4; --soft:#c3cdda; --muted:#8b98a7; --faint:#5e6b7a;
  --accent:#5b9df9; --accent-2:#74adfb; --accent-dim:rgba(91,157,249,.14); --cream:#ece6d8;
  --good:#6ee7a8; --warn:#e5d08a; --bad:#ff9a9a;
  --disp:"Space Grotesk",system-ui,sans-serif; --body:"Inter",system-ui,sans-serif;
  --mono:"JetBrains Mono",ui-monospace,monospace; --digital:"Orbitron","JetBrains Mono",monospace;
  position:relative;min-height:100vh;display:flex;flex-direction:column;background:var(--ink);color:var(--fg);
  font-family:var(--body);line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:hidden;
}
.ddhome *{box-sizing:border-box}
.ddhome a{color:inherit;text-decoration:none}
.ddhome img{max-width:100%}
.ddhome .wrap{width:100%;max-width:1000px;margin-inline:auto;padding-left:max(22px,env(safe-area-inset-left,0px));padding-right:max(22px,env(safe-area-inset-right,0px))}

.ddhome .nav{position:sticky;top:env(safe-area-inset-top,0);z-index:40;border-bottom:1px solid var(--line);background:rgba(10,14,19,.72);backdrop-filter:blur(14px)}
.ddhome .nav-in{display:flex;align-items:center;gap:1.5rem;height:66px}
.ddhome .brand{display:flex;align-items:center;gap:.6rem}
.ddhome .brand img{width:30px;height:30px;border-radius:8px}
.ddhome .brand .wm{font-family:var(--digital);font-weight:800;letter-spacing:.04em;font-size:1.02rem}
.ddhome .brand .wm .d{color:var(--accent)}
.ddhome .nav-right{margin-left:auto;display:flex;align-items:center;gap:1.1rem}
.ddhome .btn{font-family:var(--disp);font-weight:600;font-size:.92rem;padding:.62em 1.2em;border-radius:11px;border:1px solid transparent;cursor:pointer;display:inline-flex;align-items:center;gap:.5em;transition:transform .15s,background .15s,border-color .15s,color .15s;line-height:1}
.ddhome .btn:active{transform:translateY(1px)}
.ddhome .btn-ghost{background:transparent;color:var(--fg);border-color:var(--edge)}
.ddhome .btn-ghost:hover{border-color:var(--accent);color:var(--accent)}
.ddhome .btn-link{font-size:.9rem;color:var(--muted)}
.ddhome .btn-link:hover{color:var(--fg)}

.ddhome .hero{flex:1;text-align:center;display:flex;align-items:center;
  padding-top:clamp(3rem,10vh,6rem);padding-bottom:clamp(3rem,8vh,5rem);background:
  radial-gradient(1200px 640px at 50% -10%, rgba(91,157,249,.15), transparent 60%),
  radial-gradient(720px 420px at 82% 8%, rgba(236,230,216,.05), transparent 70%)}
.ddhome .pill{display:inline-flex;align-items:center;gap:.6em;font-family:var(--mono);font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;color:var(--soft);
  border:1px solid var(--line);background:rgba(255,255,255,.02);padding:.5em 1em;border-radius:999px}
.ddhome .pill .dot{width:6px;height:6px;border-radius:50%;background:var(--good);box-shadow:0 0 8px var(--good)}
.ddhome h1{font-family:var(--disp);font-weight:700;letter-spacing:-.025em;text-wrap:balance;
  font-size:clamp(2.2rem,5.6vw,3.9rem);line-height:1.04;margin:1.4rem auto .1rem;max-width:16ch}
.ddhome .sub{max-width:52ch;margin:1.3rem auto 0;color:var(--muted);font-size:clamp(1.02rem,1.8vw,1.18rem)}
.ddhome .cta-row{display:flex;gap:.8rem;justify-content:center;flex-wrap:wrap;margin-top:2rem}
.ddhome .micro{margin-top:1.1rem;font-family:var(--mono);font-size:.74rem;color:var(--faint);letter-spacing:.04em}

.ddhome .wordmark{display:flex;justify-content:center;align-items:flex-start;gap:.08em;font-family:var(--digital);font-weight:800;
  font-size:clamp(2rem,4.6vw,3rem);letter-spacing:.05em;line-height:.9;margin:2.6rem auto .6rem}
.ddhome .wordmark .drop{position:relative;display:flex;flex-direction:column;align-items:center;color:var(--accent);line-height:.78}
.ddhome .wordmark .lx{display:block}
.ddhome .wordmark .d1{font-size:.8em}.ddhome .wordmark .d2{font-size:.63em}.ddhome .wordmark .d3{font-size:.5em}
.ddhome .wordmark .d1,.ddhome .wordmark .d2,.ddhome .wordmark .d3{opacity:0;animation:ddh-emerge .5s cubic-bezier(.2,.9,.3,1.25) forwards}
.ddhome .wordmark .d1{animation-delay:.9s}.ddhome .wordmark .d2{animation-delay:1.05s}.ddhome .wordmark .d3{animation-delay:1.2s}
.ddhome .wordmark .droplet{position:absolute;left:50%;top:.78em;width:.2em;height:.2em;border-radius:50%;background:var(--accent);
  box-shadow:0 0 .45em rgba(91,157,249,.55);transform:translate(-50%,-.3em) scale(0);opacity:0;animation:ddh-drip 1.25s ease-in forwards}
@keyframes ddh-drip{0%{transform:translate(-50%,-.35em) scaleX(.55) scaleY(.4);opacity:0}13%{transform:translate(-50%,-.12em) scaleX(.68) scaleY(1.2);opacity:1}50%{transform:translate(-50%,1em) scaleX(.58) scaleY(1.4);opacity:1}67%{transform:translate(-50%,1.5em) scaleX(1.15) scaleY(.6);opacity:1}82%{transform:translate(-50%,1.5em) scaleX(2) scaleY(.22);opacity:.5}100%{transform:translate(-50%,1.5em) scaleX(2.8) scaleY(.07);opacity:0}}
@keyframes ddh-emerge{0%{opacity:0;transform:scale(.2)}60%{opacity:1;transform:scale(1.12)}100%{opacity:1;transform:scale(1)}}

.ddhome .points{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;max-width:900px;margin:clamp(2.6rem,6vh,4rem) auto 0;text-align:left}
.ddhome .pt{border:1px solid var(--line);border-radius:16px;background:linear-gradient(180deg,var(--panel),var(--ink2));padding:1.5rem 1.4rem}
.ddhome .pt .n{font-family:var(--disp);font-weight:600;font-size:1.08rem;letter-spacing:-.01em}
.ddhome .pt p{color:var(--muted);font-size:.92rem;margin:.6rem 0 0}
@media(max-width:760px){.ddhome .points{grid-template-columns:1fr;max-width:460px}}

.ddhome footer{border-top:1px solid var(--line);padding-block:2.4rem}
.ddhome .foot{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.ddhome .foot .brand img{width:26px;height:26px;border-radius:7px}
.ddhome .foot .wm{font-family:var(--digital);font-weight:800;letter-spacing:.04em;font-size:.92rem;color:var(--soft)}
.ddhome .foot .links{display:flex;gap:1.4rem;font-size:.86rem;color:var(--muted)}
.ddhome .foot .links a:hover{color:var(--fg)}
.ddhome .foot small{font-family:var(--mono);font-size:.74rem;color:var(--faint)}

/* ---- waitlist modal (classes used by WaitlistModal) ---- */
.ddhome .dd-btn{font-family:var(--disp);font-weight:600;font-size:.92rem;padding:.62em 1.2em;border-radius:11px;border:1px solid transparent;cursor:pointer;display:inline-flex;align-items:center;gap:.5em;transition:transform .15s,background .15s,border-color .15s,color .15s;line-height:1}
.ddhome .dd-btn:active{transform:translateY(1px)}
.ddhome .dd-primary{background:var(--accent);color:#07101f;box-shadow:0 10px 30px -12px rgba(91,157,249,.7)}
.ddhome .dd-primary:hover{background:var(--accent-2)}
.ddhome .dd-ghost{background:transparent;color:var(--fg);border-color:var(--edge)}
.ddhome .dd-ghost:hover{border-color:var(--accent);color:var(--accent)}
.ddhome .dd-overlay{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(4,8,13,.72);backdrop-filter:blur(4px)}
.ddhome .dd-modal{width:100%;max-width:440px;background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:1.6rem;box-shadow:0 30px 80px -20px rgba(0,0,0,.7)}
.ddhome .dd-modal h2{font-family:var(--disp);font-weight:700;font-size:1.3rem;margin:0 0 .3rem}
.ddhome .dd-modal .lead{color:var(--muted);font-size:.9rem;margin:0 0 1.2rem}
.ddhome .dd-field{display:flex;flex-direction:column;gap:.35rem;margin-bottom:1rem}
.ddhome .dd-field label{font-family:var(--mono);font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.ddhome .dd-field input,.ddhome .dd-field select,.ddhome .dd-field textarea{width:100%;background:var(--ink);border:1px solid var(--line);border-radius:10px;padding:.7em .8em;color:var(--fg);font-family:var(--body);font-size:.95rem}
.ddhome .dd-field textarea{resize:vertical;min-height:70px}
.ddhome .dd-field input:focus,.ddhome .dd-field select:focus,.ddhome .dd-field textarea:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
.ddhome .dd-modal-actions{display:flex;gap:.7rem;margin-top:.4rem}
.ddhome .dd-modal-actions .dd-btn{flex:1;justify-content:center}
.ddhome .dd-err{color:#ff8182;font-size:.85rem;margin:.2rem 0 .8rem}
.ddhome .dd-done{text-align:center;padding:1rem 0}
.ddhome .dd-done .check{width:48px;height:48px;border-radius:50%;background:rgba(91,157,249,.15);color:var(--accent);display:flex;align-items:center;justify-content:center;font-size:1.6rem;margin:0 auto 1rem}

@media(prefers-reduced-motion:reduce){
  .ddhome .wordmark .droplet{display:none}
  .ddhome .wordmark .d1,.ddhome .wordmark .d2,.ddhome .wordmark .d3{opacity:1;animation:none}
  .ddhome *{transition:none!important}
}
`;
