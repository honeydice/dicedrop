import Link from 'next/link';
import { WaitlistModal } from '@/components/WaitlistModal';

/** Public marketing homepage at '/'. Operators see a Dashboard button back to the console. */
export function Landing({ isOperator }: { isOperator: boolean }) {
  return (
    <div className="ddhome">
      <style>{CSS}</style>

      <nav className="nav" id="nav">
        <div className="wrap nav-in">
          <a className="brand" href="#top">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="DiceDrop" width={30} height={30} />
            <span className="wm">Dice<span className="d">Drop</span></span>
          </a>
          <div className="nav-links">
            <a href="#product">Product</a>
            <a href="#how">How it works</a>
            <a href="#scale">Scale</a>
            <Link href="/docs">Docs</Link>
          </div>
          <div className="nav-right">
            {isOperator ? (
              <Link className="btn btn-ghost" href="/dashboard">Dashboard &rarr;</Link>
            ) : (
              <Link className="btn-link" href="/login">Sign in</Link>
            )}
            <WaitlistModal />
          </div>
        </div>
      </nav>

      <header className="hero" id="top">
        <div className="wrap">
          <span className="pill"><span className="dot" />Managed Orders Infrastructure</span>
          <div className="wordmark" style={{ marginTop: '1.4rem' }} aria-label="DiceDrop">
            <span className="lx">Dice</span>
            <span className="drop" aria-hidden="true">
              <span className="lx d0">D</span><span className="droplet" />
              <span className="lx d1">r</span><span className="lx d2">o</span><span className="lx d3">p</span>
            </span>
          </div>
          <h1>Fulfill every dropship order through <span className="by">your</span> accounts.</h1>
          <p className="sub">
            DiceDrop places each sale through our own managed marketplace accounts and prepaid wallet &mdash; so you scale without ever building accounts or hitting a credit limit again.
          </p>
          <div className="cta-row">
            <WaitlistModal />
            <a className="btn btn-ghost" href="#how">See how it works</a>
          </div>
          <div className="micro">No account setup &middot; No credit limits &middot; Delivery proof on every order</div>

          <div className="stage" id="product">
            <div className="window">
              <div className="winbar">
                <div className="dots"><i /><i /><i /></div>
                <div className="winurl">app.dicedrop.com/orders</div>
                <div className="winbadge"><span className="dot" />live</div>
              </div>
              <div className="winbody">
                <aside className="winside">
                  <div className="grp">Operations</div>
                  <div className="nv on"><span className="ic" />Orders</div>
                  <div className="nv"><span className="ic" />Accounts</div>
                  <div className="nv"><span className="ic" />Funding</div>
                  <div className="nv"><span className="ic" />Clients</div>
                  <div className="grp" style={{ marginTop: '1rem' }}>Ledger</div>
                  <div className="nv"><span className="ic" />Wallet</div>
                  <div className="nv"><span className="ic" />Tracking</div>
                </aside>
                <main className="winmain">
                  <div className="statrow">
                    <div className="stat"><div className="k">Orders today</div><div className="v">1,284</div></div>
                    <div className="stat"><div className="k">Placed auto</div><div className="v a">99.2%</div></div>
                    <div className="stat"><div className="k">Wallet balance</div><div className="v g">$48,210</div></div>
                    <div className="stat"><div className="k">Delivered</div><div className="v g">11,516</div></div>
                  </div>
                  <table>
                    <thead><tr>
                      <th>Order</th><th className="cell-hide">Account</th><th>Status</th><th className="cell-hide">Tracking</th><th className="r">Cost</th>
                    </tr></thead>
                    <tbody>
                      <tr><td className="oid">DD-100142</td><td className="cell-hide">AA037</td><td><span className="chip ok">delivered</span></td><td className="cell-hide">DCX&middot;9261&hellip;</td><td className="r">$12.35</td></tr>
                      <tr><td className="oid">DD-100141</td><td className="cell-hide">AA023</td><td><span className="chip ship">shipped</span></td><td className="cell-hide">DCX&middot;9261&hellip;</td><td className="r">$43.87</td></tr>
                      <tr><td className="oid">DD-100140</td><td className="cell-hide">AA039</td><td><span className="chip ok">delivered</span></td><td className="cell-hide">DCX&middot;9260&hellip;</td><td className="r">$6.45</td></tr>
                      <tr><td className="oid">DD-100139</td><td className="cell-hide">AA026</td><td><span className="chip wait">ordering</span></td><td className="cell-hide">&mdash;</td><td className="r">$14.98</td></tr>
                      <tr><td className="oid">DD-100138</td><td className="cell-hide">AA033</td><td><span className="chip ship">shipped</span></td><td className="cell-hide">DCX&middot;9260&hellip;</td><td className="r">$35.66</td></tr>
                      <tr><td className="oid">DD-100137</td><td className="cell-hide">AA005</td><td><span className="chip ok">delivered</span></td><td className="cell-hide">DCX&middot;9259&hellip;</td><td className="r">$10.99</td></tr>
                    </tbody>
                  </table>
                </main>
              </div>
            </div>
          </div>
        </div>
      </header>

      <section className="trust">
        <div className="wrap">
          <span className="lbl">Fund your wallet with</span>
          <span className="pay">Stripe</span>
          <span className="pay">PayPal</span>
          <span className="pay">Payoneer</span>
          <span className="pay">Crypto</span>
        </div>
      </section>

      <section className="sec" id="how">
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">What DiceDrop runs for you</span>
            <h2>The whole fulfillment stack, handled.</h2>
            <p>Connect your store once. Every sale flows through our accounts, our wallet, and our tracking &mdash; automatically.</p>
          </div>
          <div className="bento">
            <div className="card big">
              <div className="glow" />
              <div className="n">01 &middot; MANAGED ACCOUNTS</div>
              <h3>Our marketplace accounts, your scale</h3>
              <p>Order through our warmed library of Amazon accounts &mdash; with Walmart and AliExpress growing &mdash; so you never build, warm, or babysit a buyer account again.</p>
              <div className="mini">
                <div className="acct"><div className="top"><span className="g" />AA037</div><div className="bal">$2.64 gift card</div><div className="bar"><i style={{ width: '26%' }} /></div></div>
                <div className="acct"><div className="top"><span className="g" />AA023</div><div className="bal">$18.90 gift card</div><div className="bar"><i style={{ width: '72%' }} /></div></div>
                <div className="acct"><div className="top"><span className="g" />AA039</div><div className="bal">$44.10 gift card</div><div className="bar"><i style={{ width: '94%' }} /></div></div>
              </div>
            </div>
            <div className="card sm">
              <div className="n">02 &middot; AUTO ORDERING</div>
              <h3>Sale in, order out</h3>
              <p>A sale hits your store and the order is placed within minutes. No tabs, no copy-paste, no missed SLAs.</p>
            </div>
            <div className="card half">
              <div className="n">03 &middot; TRACKING &amp; PROOF</div>
              <h3>Watched to the doorstep</h3>
              <p>Every package tracked to delivery, with the carrier&rsquo;s drop-off photo saved as proof against claims.</p>
            </div>
            <div className="card half">
              <div className="n">04 &middot; PREPAID WALLET</div>
              <h3>One balance covers every buy</h3>
              <p>Load with Stripe, PayPal, Payoneer or crypto. We front the purchase; your wallet settles it &mdash; clean ledger, per order.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="sec" id="flow" style={{ paddingTop: 0 }}>
        <div className="wrap">
          <div className="sec-head">
            <span className="eyebrow">How it works</span>
            <h2>Three steps from sale to delivered.</h2>
          </div>
          <div className="flow">
            <div className="step"><div className="num">1</div><h4>Connect your store</h4><p>One API key links your eBay or managed storefront to DiceDrop. Orders start flowing instantly.</p></div>
            <div className="step"><div className="num">2</div><h4>We place &amp; fund it</h4><p>The brain picks the best account, funds it from your wallet, and buys &mdash; never touching a credit card.</p></div>
            <div className="step"><div className="num">3</div><h4>Track to delivered</h4><p>Tracking syncs back to your store automatically, with delivery proof archived for every order.</p></div>
          </div>
        </div>
      </section>

      <section className="sec" id="scale" style={{ paddingTop: 0 }}>
        <div className="wrap">
          <div className="band">
            <div><div className="num">11,516</div><div className="cap">Orders delivered / mo</div></div>
            <div><div className="num">99.2<span className="u">%</span></div><div className="cap">Placed automatically</div></div>
            <div><div className="num">&lt;3<span className="u">m</span></div><div className="cap">Sale &rarr; order placed</div></div>
            <div><div className="num">$0</div><div className="cap">On credit cards</div></div>
          </div>
        </div>
      </section>

      <section className="sec final" id="join" style={{ paddingTop: 0 }}>
        <div className="wrap">
          <div className="inner">
            <h2>Stop building accounts.<br />Start shipping.</h2>
            <p>Join the waitlist and we&rsquo;ll onboard your stores onto DiceDrop&rsquo;s managed fulfillment.</p>
            <div className="cta-row">
              <WaitlistModal />
              <Link className="btn btn-ghost" href="/docs">Read the docs</Link>
            </div>
          </div>
        </div>
      </section>

      <footer>
        <div className="wrap foot">
          <a className="brand" href="#top" style={{ display: 'flex', alignItems: 'center', gap: '.6rem' }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="DiceDrop" width={26} height={26} />
            <span className="wm">Dice<span style={{ color: 'var(--accent)' }}>Drop</span></span>
          </a>
          <div className="links">
            <a href="#product">Product</a><a href="#how">How it works</a><Link href="/docs">Docs</Link>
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
  position:relative;min-height:100vh;background:var(--ink);color:var(--fg);
  font-family:var(--body);line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:hidden;
}
.ddhome *{box-sizing:border-box}
.ddhome a{color:inherit;text-decoration:none}
.ddhome img{max-width:100%}
.ddhome .wrap{width:100%;max-width:1160px;margin-inline:auto;padding-left:max(22px,env(safe-area-inset-left,0px));padding-right:max(22px,env(safe-area-inset-right,0px))}
.ddhome .eyebrow{font-family:var(--mono);font-size:.72rem;letter-spacing:.24em;text-transform:uppercase;color:var(--accent)}

.ddhome .nav{position:sticky;top:env(safe-area-inset-top,0);z-index:40;border-bottom:1px solid var(--line);background:rgba(10,14,19,.72);backdrop-filter:blur(14px)}
.ddhome .nav-in{display:flex;align-items:center;gap:1.5rem;height:66px}
.ddhome .brand{display:flex;align-items:center;gap:.6rem}
.ddhome .brand img{width:30px;height:30px;border-radius:8px}
.ddhome .brand .wm{font-family:var(--digital);font-weight:800;letter-spacing:.04em;font-size:1.02rem}
.ddhome .brand .wm .d{color:var(--accent)}
.ddhome .nav-links{display:flex;gap:1.6rem;margin-left:1rem}
.ddhome .nav-links a{font-size:.9rem;color:var(--muted);transition:color .15s}
.ddhome .nav-links a:hover{color:var(--fg)}
.ddhome .nav-right{margin-left:auto;display:flex;align-items:center;gap:.9rem}
.ddhome .btn,.ddhome .dd-btn{font-family:var(--disp);font-weight:600;font-size:.92rem;padding:.62em 1.2em;border-radius:11px;border:1px solid transparent;cursor:pointer;display:inline-flex;align-items:center;gap:.5em;transition:transform .15s,background .15s,border-color .15s,color .15s;line-height:1}
.ddhome .btn:active,.ddhome .dd-btn:active{transform:translateY(1px)}
.ddhome .btn-primary,.ddhome .dd-primary{background:var(--accent);color:#07101f;box-shadow:0 10px 30px -12px rgba(91,157,249,.7)}
.ddhome .btn-primary:hover,.ddhome .dd-primary:hover{background:var(--accent-2)}
.ddhome .btn-ghost,.ddhome .dd-ghost{background:transparent;color:var(--fg);border-color:var(--edge)}
.ddhome .btn-ghost:hover,.ddhome .dd-ghost:hover{border-color:var(--accent);color:var(--accent)}
.ddhome .btn-link{font-size:.9rem;color:var(--muted)}
.ddhome .btn-link:hover{color:var(--fg)}
@media(max-width:780px){.ddhome .nav-links{display:none}}

.ddhome .hero{text-align:center;padding-top:clamp(3rem,8vh,5.5rem);padding-bottom:clamp(2rem,5vh,3.5rem);background:
  radial-gradient(1200px 640px at 50% -10%, rgba(91,157,249,.15), transparent 60%),
  radial-gradient(720px 420px at 82% 8%, rgba(236,230,216,.05), transparent 70%)}
.ddhome .pill{display:inline-flex;align-items:center;gap:.6em;font-family:var(--mono);font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;color:var(--soft);
  border:1px solid var(--line);background:rgba(255,255,255,.02);padding:.5em 1em;border-radius:999px}
.ddhome .pill .dot{width:6px;height:6px;border-radius:50%;background:var(--good);box-shadow:0 0 8px var(--good)}
.ddhome h1{font-family:var(--disp);font-weight:700;letter-spacing:-.025em;text-wrap:balance;
  font-size:clamp(2.4rem,6.2vw,4.4rem);line-height:1.02;margin:1.5rem auto .1rem;max-width:15ch}
.ddhome h1 .by{color:var(--accent)}
.ddhome .sub{max-width:54ch;margin:1.3rem auto 0;color:var(--muted);font-size:clamp(1.02rem,1.8vw,1.2rem)}
.ddhome .cta-row{display:flex;gap:.8rem;justify-content:center;flex-wrap:wrap;margin-top:2rem}
.ddhome .micro{margin-top:1.1rem;font-family:var(--mono);font-size:.74rem;color:var(--faint);letter-spacing:.04em}

.ddhome .wordmark{display:inline-flex;align-items:flex-start;gap:.08em;font-family:var(--digital);font-weight:800;
  font-size:clamp(1.5rem,3.4vw,2.1rem);letter-spacing:.05em;line-height:.9}
.ddhome .wordmark .drop{position:relative;display:flex;flex-direction:column;align-items:center;color:var(--accent);line-height:.78}
.ddhome .wordmark .lx{display:block}
.ddhome .wordmark .d1{font-size:.8em}.ddhome .wordmark .d2{font-size:.63em}.ddhome .wordmark .d3{font-size:.5em}
.ddhome .wordmark .d1,.ddhome .wordmark .d2,.ddhome .wordmark .d3{opacity:0;animation:ddh-emerge .5s cubic-bezier(.2,.9,.3,1.25) forwards}
.ddhome .wordmark .d1{animation-delay:.9s}.ddhome .wordmark .d2{animation-delay:1.05s}.ddhome .wordmark .d3{animation-delay:1.2s}
.ddhome .wordmark .droplet{position:absolute;left:50%;top:.78em;width:.2em;height:.2em;border-radius:50%;background:var(--accent);
  box-shadow:0 0 .45em rgba(91,157,249,.55);transform:translate(-50%,-.3em) scale(0);opacity:0;animation:ddh-drip 1.25s ease-in forwards}
@keyframes ddh-drip{0%{transform:translate(-50%,-.35em) scaleX(.55) scaleY(.4);opacity:0}13%{transform:translate(-50%,-.12em) scaleX(.68) scaleY(1.2);opacity:1}50%{transform:translate(-50%,1em) scaleX(.58) scaleY(1.4);opacity:1}67%{transform:translate(-50%,1.5em) scaleX(1.15) scaleY(.6);opacity:1}82%{transform:translate(-50%,1.5em) scaleX(2) scaleY(.22);opacity:.5}100%{transform:translate(-50%,1.5em) scaleX(2.8) scaleY(.07);opacity:0}}
@keyframes ddh-emerge{0%{opacity:0;transform:scale(.2)}60%{opacity:1;transform:scale(1.12)}100%{opacity:1;transform:scale(1)}}

.ddhome .stage{margin-top:clamp(2.5rem,6vh,4rem);position:relative}
.ddhome .stage::before{content:"";position:absolute;left:50%;top:-6%;transform:translateX(-50%);width:80%;height:120%;z-index:-1;
  background:radial-gradient(60% 50% at 50% 30%,rgba(91,157,249,.18),transparent 70%);filter:blur(10px)}
.ddhome .window{max-width:1000px;margin-inline:auto;border:1px solid var(--edge);border-radius:16px;overflow:hidden;background:var(--panel);
  box-shadow:0 50px 120px -40px rgba(0,0,0,.85),0 0 0 1px rgba(255,255,255,.02) inset}
.ddhome .winbar{display:flex;align-items:center;gap:.9rem;padding:.7rem .95rem;border-bottom:1px solid var(--line);background:var(--raised)}
.ddhome .dots{display:flex;gap:.4rem}.ddhome .dots i{width:11px;height:11px;border-radius:50%;display:block}
.ddhome .dots i:nth-child(1){background:#ff5f57}.ddhome .dots i:nth-child(2){background:#febc2e}.ddhome .dots i:nth-child(3){background:#28c840}
.ddhome .winurl{flex:1;max-width:320px;margin-inline:auto;font-family:var(--mono);font-size:.74rem;color:var(--muted);
  background:var(--ink);border:1px solid var(--line);border-radius:7px;padding:.3em .8em;text-align:center}
.ddhome .winbadge{font-family:var(--mono);font-size:.68rem;color:var(--good);display:inline-flex;align-items:center;gap:.4em}
.ddhome .winbadge .dot{width:6px;height:6px;border-radius:50%;background:var(--good);box-shadow:0 0 7px var(--good)}
.ddhome .winbody{display:grid;grid-template-columns:168px 1fr;min-height:360px}
.ddhome .winside{border-right:1px solid var(--line);padding:1rem .7rem;background:var(--ink2)}
.ddhome .winside .grp{font-family:var(--mono);font-size:.62rem;letter-spacing:.16em;text-transform:uppercase;color:var(--faint);margin:.2rem .5rem .5rem}
.ddhome .winside .nv{display:flex;align-items:center;gap:.6rem;padding:.5em .6em;border-radius:8px;font-size:.84rem;color:var(--muted);margin-bottom:.15rem}
.ddhome .winside .nv.on{background:var(--accent-dim);color:var(--fg)}
.ddhome .winside .nv .ic{width:15px;height:15px;border-radius:4px;background:currentColor;opacity:.55}
.ddhome .winmain{padding:1.1rem 1.2rem;min-width:0}
.ddhome .statrow{display:flex;gap:.7rem;margin-bottom:1rem;flex-wrap:wrap}
.ddhome .stat{flex:1;min-width:110px;border:1px solid var(--line);border-radius:10px;padding:.7rem .85rem;background:var(--ink2)}
.ddhome .stat .k{font-family:var(--mono);font-size:.62rem;letter-spacing:.12em;text-transform:uppercase;color:var(--faint)}
.ddhome .stat .v{font-family:var(--disp);font-weight:700;font-size:1.3rem;margin-top:.2rem}
.ddhome .stat .v.g{color:var(--good)}.ddhome .stat .v.a{color:var(--accent)}
.ddhome table{width:100%;border-collapse:collapse;font-size:.8rem}
.ddhome thead th{text-align:left;font-family:var(--mono);font-size:.62rem;letter-spacing:.1em;text-transform:uppercase;color:var(--faint);
  padding:.5rem .7rem;border-bottom:1px solid var(--line);background:var(--raised)}
.ddhome thead th.r,.ddhome tbody td.r{text-align:right}
.ddhome tbody td{padding:.6rem .7rem;border-bottom:1px solid var(--line);font-family:var(--mono);color:var(--soft)}
.ddhome tbody tr:nth-child(even){background:rgba(255,255,255,.012)}
.ddhome .oid{color:var(--accent)}
.ddhome .chip{display:inline-block;font-family:var(--mono);font-size:.62rem;font-weight:600;text-transform:uppercase;letter-spacing:.05em;padding:.18em .6em;border-radius:5px;border:1px solid}
.ddhome .chip.ok{color:var(--good);border-color:rgba(110,231,168,.35);background:rgba(110,231,168,.08)}
.ddhome .chip.ship{color:var(--accent);border-color:rgba(91,157,249,.35);background:rgba(91,157,249,.08)}
.ddhome .chip.wait{color:var(--warn);border-color:rgba(229,208,138,.35);background:rgba(229,208,138,.08)}
@media(max-width:720px){.ddhome .winside{display:none}.ddhome .winbody{grid-template-columns:1fr}.ddhome .winurl{display:none}.ddhome .cell-hide{display:none}}

.ddhome .trust{border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding-block:1.6rem;margin-top:clamp(3rem,7vh,5rem)}
.ddhome .trust .wrap{display:flex;align-items:center;justify-content:center;gap:2.4rem;flex-wrap:wrap}
.ddhome .trust .lbl{font-family:var(--mono);font-size:.7rem;letter-spacing:.16em;text-transform:uppercase;color:var(--faint)}
.ddhome .trust .pay{font-family:var(--disp);font-weight:600;font-size:1rem;color:var(--muted);opacity:.8}

.ddhome .sec{padding-block:clamp(3.5rem,9vh,6rem)}
.ddhome .sec-head{text-align:center;max-width:40ch;margin:0 auto 3rem}
.ddhome .sec-head h2{font-family:var(--disp);font-weight:700;letter-spacing:-.02em;font-size:clamp(1.8rem,4vw,2.7rem);line-height:1.08;margin:.8rem 0 0;text-wrap:balance}
.ddhome .sec-head p{color:var(--muted);margin-top:.9rem;font-size:1.02rem}

.ddhome .bento{display:grid;grid-template-columns:repeat(6,1fr);gap:16px}
.ddhome .card{border:1px solid var(--line);border-radius:18px;background:linear-gradient(180deg,var(--panel),var(--ink2));padding:1.6rem 1.5rem;position:relative;overflow:hidden}
.ddhome .card .n{font-family:var(--mono);font-size:.68rem;color:var(--accent);letter-spacing:.14em}
.ddhome .card h3{font-family:var(--disp);font-weight:600;font-size:1.22rem;margin:.9rem 0 .5rem;letter-spacing:-.01em}
.ddhome .card p{color:var(--muted);font-size:.93rem;margin:0}
.ddhome .card.big{grid-column:span 4}
.ddhome .card.sm{grid-column:span 2}
.ddhome .card.half{grid-column:span 3}
.ddhome .card .glow{position:absolute;right:-40px;top:-40px;width:180px;height:180px;border-radius:50%;background:radial-gradient(circle,rgba(91,157,249,.2),transparent 68%);pointer-events:none}
.ddhome .mini{margin-top:1.4rem;border:1px solid var(--line);border-radius:12px;background:var(--ink2);padding:.9rem;display:flex;gap:.6rem;flex-wrap:wrap}
.ddhome .mini .acct{flex:1;min-width:120px;border:1px solid var(--line);border-radius:9px;padding:.6rem .7rem;background:var(--panel)}
.ddhome .mini .acct .top{display:flex;align-items:center;gap:.5rem;font-family:var(--mono);font-size:.76rem}
.ddhome .mini .acct .top .g{width:7px;height:7px;border-radius:50%;background:var(--good);box-shadow:0 0 6px var(--good)}
.ddhome .mini .acct .bal{font-family:var(--mono);font-size:.7rem;color:var(--good);margin-top:.35rem}
.ddhome .mini .acct .bar{height:4px;border-radius:3px;background:var(--line);margin-top:.5rem;overflow:hidden}
.ddhome .mini .acct .bar i{display:block;height:100%;background:var(--accent)}
@media(max-width:900px){.ddhome .bento{grid-template-columns:repeat(2,1fr)}.ddhome .card.big,.ddhome .card.sm,.ddhome .card.half{grid-column:span 2}}
@media(max-width:560px){.ddhome .bento{grid-template-columns:1fr}.ddhome .card.big,.ddhome .card.sm,.ddhome .card.half{grid-column:span 1}}

.ddhome .flow{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:16px;overflow:hidden}
.ddhome .step{background:var(--panel);padding:1.8rem 1.5rem}
.ddhome .step .num{font-family:var(--digital);font-weight:800;font-size:1.1rem;color:var(--accent);width:40px;height:40px;border:1px solid var(--edge);border-radius:11px;display:flex;align-items:center;justify-content:center;margin-bottom:1rem}
.ddhome .step h4{font-family:var(--disp);font-weight:600;font-size:1.08rem;margin:0 0 .4rem}
.ddhome .step p{color:var(--muted);font-size:.9rem;margin:0}
@media(max-width:760px){.ddhome .flow{grid-template-columns:1fr}}

.ddhome .band{border:1px solid var(--line);border-radius:20px;background:
  radial-gradient(700px 300px at 50% 0%,rgba(91,157,249,.1),transparent 70%),var(--ink2);
  padding:clamp(2rem,5vw,3rem);display:grid;grid-template-columns:repeat(4,1fr);gap:1.5rem;text-align:center}
.ddhome .band .num{font-family:var(--disp);font-weight:700;font-size:clamp(1.9rem,4vw,2.9rem);letter-spacing:-.02em;line-height:1}
.ddhome .band .num .u{color:var(--accent)}
.ddhome .band .cap{font-family:var(--mono);font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin-top:.5rem}
@media(max-width:700px){.ddhome .band{grid-template-columns:repeat(2,1fr);gap:1.8rem 1rem}}

.ddhome .final{text-align:center}
.ddhome .final .inner{border:1px solid var(--edge);border-radius:24px;padding:clamp(2.5rem,6vw,4rem) 1.5rem;position:relative;overflow:hidden;
  background:radial-gradient(800px 360px at 50% -20%,rgba(91,157,249,.2),transparent 65%),linear-gradient(180deg,var(--panel),var(--ink2))}
.ddhome .final h2{font-family:var(--disp);font-weight:700;font-size:clamp(2rem,5vw,3.2rem);letter-spacing:-.02em;margin:0 0 1rem;line-height:1.05;text-wrap:balance}
.ddhome .final p{color:var(--muted);max-width:46ch;margin:0 auto 2rem;font-size:1.05rem}

.ddhome footer{border-top:1px solid var(--line);padding-block:2.6rem;margin-top:clamp(3rem,7vh,5rem)}
.ddhome .foot{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.ddhome .foot .brand img{width:26px;height:26px;border-radius:7px}
.ddhome .foot .wm{font-family:var(--digital);font-weight:800;letter-spacing:.04em;font-size:.92rem;color:var(--soft)}
.ddhome .foot .links{display:flex;gap:1.4rem;font-size:.86rem;color:var(--muted)}
.ddhome .foot .links a:hover{color:var(--fg)}
.ddhome .foot small{font-family:var(--mono);font-size:.74rem;color:var(--faint)}

/* ---- waitlist modal (classes used by WaitlistModal) ---- */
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
