"""DiceDrop worker. Runs on each VPS box next to Kameleo.

What it does:
  * checks in with DiceDrop every 15 seconds and reports whether Kameleo is up
  * when the operator asks, signs one of this box's accounts in to Amazon through that account's own
    Kameleo profile and dedicated proxy, then reports the result and a screenshot
  * when the operator clicks "Order now (cart only)": item in cart, buyer address added, gift note added,
    totals read, screenshot taken. Nothing is bought.
  * when the operator clicks "Place order (real)": the same steps, then the order is placed once and the
    confirmation page is captured.
  * every 30 minutes (set in DiceDrop), looks at each account's placed orders on Amazon and reports
    shipped, delivered, or cancelled, with a picture of the order's tracking page.
The box only ever calls out. It picks up new versions of this file on its own.
"""
import base64
import json
import os
import random
import socket
import ssl
import re
import hashlib
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "0.95.0"
DD_URL = os.environ.get("DD_URL", "https://dicedrop.vercel.app").rstrip("/")
TOKEN = os.environ.get("DD_BOX_TOKEN", "")
KAMELEO = os.environ.get("KAMELEO_URL", "http://127.0.0.1:5050").rstrip("/")
LIB = "/app/pylib"
HEARTBEAT_SECONDS = 15
UPDATE_CHECK_SECONDS = 60
AGENT = "DiceDropWorker/" + VERSION

# Set when a newer worker is waiting: no new jobs start, running ones finish, then the worker restarts.
DRAINING = [0.0]


class Slots:
    """How many jobs this box runs at the same time (each one is one account in its own browser)."""

    def __init__(self, size=1):
        self.size = size
        self.active = 0
        self.guard = threading.Lock()

    def resize(self, size):
        with self.guard:
            self.size = max(1, min(int(size), 8))

    def acquire(self, blocking=False, reserve=0):
        # reserve leaves that many slots free for higher-priority work (orders). Warm-up passes a reserve so it
        # never fills the last slot; orders pass reserve=0 and may use the whole box.
        if DRAINING[0]:
            return False
        with self.guard:
            ceiling = max(1, self.size - max(0, reserve))
            if self.active < ceiling:
                self.active += 1
                return True
            return False

    def release(self):
        with self.guard:
            self.active = max(0, self.active - 1)

    def locked(self):
        return self.active > 0


class PerJob(threading.local):
    """Each running job keeps its own notes (screenshot, flags, what it is doing), so jobs never mix."""

    def __init__(self):
        self.data = {"text": ""}

    def __getitem__(self, key):
        return self.data[key]

    def __setitem__(self, key, value):
        self.data[key] = value
        if key == "text":
            with state_guard:
                if value:
                    running_text[threading.get_ident()] = str(value)
                else:
                    running_text.pop(threading.get_ident(), None)

    def get(self, key, default=None):
        return self.data.get(key, default)


state_guard = threading.Lock()
running_text = {}      # what each running job is doing, for the VPS page
busy_accounts = set()  # an account is only ever open in one browser at a time
started_orders = set() # an order run is only ever started once by this worker
running_jobs = {}      # thread ident -> {label, started, closer, reaped}: live jobs, watched for hangs
job_lock = Slots(1)
ORDER_RESERVE = 1  # warm-up always leaves this many job slots free so a dispatched order never waits behind it
MAX_JOB_SECONDS = 600  # a job still running after 10 min is treated as hung; its browser is force-closed to free the slot (lowered from 15 so a flaky-proxy stall frees the box faster)
WATCHDOG_SECONDS = 30  # how often the watchdog looks for a hung job
current_job = PerJob()
install_guard = threading.Lock()
stderr_guard = threading.Lock()
stderr_users = [0, None]


def start_job(target, argument, label, order_id=""):
    """Runs one job on its own thread and frees its account when it ends, whatever happens."""
    def run():
        ident = threading.get_ident()
        with state_guard:
            running_jobs[ident] = {"label": label, "started": time.time(), "closer": None, "reaped": False}
        try:
            target(argument)
        finally:
            with state_guard:
                busy_accounts.discard(label)
                running_text.pop(ident, None)
                running_jobs.pop(ident, None)

    with state_guard:
        busy_accounts.add(label)
        if order_id:
            started_orders.add(order_id)
    threading.Thread(target=run, daemon=True).start()


def register_job_closer(closer):
    """A running job registers how to force its own browser shut, so the watchdog can free the slot if it hangs."""
    with state_guard:
        info = running_jobs.get(threading.get_ident())
        if info is not None:
            info["closer"] = closer


def register_job_shotter(shotter):
    """A running order job registers how to snap its current page, so the watchdog can grab one picture of a
    wedged checkout before it force-closes the browser. Best-effort: if the page is already dead, it is skipped."""
    with state_guard:
        info = running_jobs.get(threading.get_ident())
        if info is not None:
            info["shotter"] = shotter


def watchdog():
    """Frees a slot held by a hung job. A browser or network wait that never returns leaves a job thread stuck
    holding its slot (and its account) forever — enough of those and a box jams. When a job has run past
    MAX_JOB_SECONDS, force its browser profile shut: the stuck call then raises, the thread unwinds, and it
    releases its own slot the normal way. Only the browser is touched here, so there is no double-release."""
    while True:
        try:
            time.sleep(WATCHDOG_SECONDS)
            now = time.time()
            with state_guard:
                stuck = [(ident, dict(info)) for ident, info in running_jobs.items()
                         if not info.get("reaped") and now - info.get("started", now) > MAX_JOB_SECONDS]
                for ident, _ in stuck:
                    if ident in running_jobs:
                        running_jobs[ident]["reaped"] = True
            for ident, info in stuck:
                mins = int((now - info.get("started", now)) / 60)
                log("watchdog: job on " + str(info.get("label")) + " has run " + str(mins)
                    + " min with no finish — forcing its browser shut to free the slot")
                # Snap one picture of the wedged page BEFORE killing the browser, so the stuck order
                # carries a screenshot to look at. Best-effort — a truly dead page just yields nothing.
                shotter = info.get("shotter")
                if shotter:
                    try:
                        shotter()
                    except Exception as failure:
                        log("watchdog: could not snap the stuck page for " + str(info.get("label")) + ": " + str(failure)[:160])
                closer = info.get("closer")
                if closer:
                    try:
                        closer()
                    except Exception as failure:
                        log("watchdog: could not close the browser for " + str(info.get("label")) + ": " + str(failure)[:160])
        except Exception as failure:
            try:
                log("watchdog hiccup: " + str(failure)[:160])
            except Exception:
                pass


recent_lines = []


def log(message):
    line = time.strftime("%Y-%m-%d %H:%M:%S") + " " + str(message)
    print(line, flush=True)
    recent_lines.append(line[:300])
    del recent_lines[:-80]


def ship_log(kind, extra=""):
    """Send the last lines of this box's log to DiceDrop, so a problem can be read without logging in to the box."""
    try:
        call("/api/worker/v1/log", {"type": kind, "text": (extra + "\n" if extra else "") + "\n".join(recent_lines[-45:])})
    except Exception:
        pass


# ---------------------------------------------------------------- talking to DiceDrop

def call(path, body=None, timeout=45):
    request = urllib.request.Request(
        DD_URL + path,
        data=json.dumps(body or {}).encode(),
        headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json", "User-Agent": AGENT},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode() or "{}")


def report(label, **fields):
    """Tell DiceDrop how an account is doing. Never raises, so a hiccup cannot break a sign-in."""
    try:
        call("/api/worker/v1/accounts/update", dict(fields, account=label))
    except Exception as error:
        log("could not report on " + label + ": " + str(error))


# ---------------------------------------------------------------- talking to Kameleo on this box

def kameleo(method, path, body=None, timeout=60):
    request = urllib.request.Request(
        KAMELEO + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "User-Agent": AGENT},
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        detail = error.read().decode()[:300]
        raise RuntimeError("Kameleo answered " + str(error.code) + " on " + path + ". " + detail)


def kameleo_state():
    try:
        kameleo("GET", "/general/healthcheck", timeout=5)
        return "kameleo ready"
    except Exception:
        return "kameleo starting"


def idle_state():
    # Idle status: ping Multilogin (the engine this fleet runs), not Kameleo, so a wedged
    # Multilogin agent shows up as "starting" instead of hiding behind a healthy-looking Kameleo ping.
    return "multilogin ready" if mlx_launcher_up() else "multilogin starting"


def ensure_playwright():
    """Playwright is only the remote control for Kameleo's browser. Install it once, next to the worker."""
    import importlib

    # The remote control needs one small system library that the slim container image leaves out.
    if not any(os.path.exists(path) for path in ("/usr/lib/x86_64-linux-gnu/libatomic.so.1", "/lib/x86_64-linux-gnu/libatomic.so.1", "/usr/lib64/libatomic.so.1")):
        log("installing a missing system library (one time)")
        env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
        subprocess.check_call(["apt-get", "update", "-qq"], env=env, stdout=subprocess.DEVNULL)
        subprocess.check_call(["apt-get", "install", "-y", "-qq", "--no-install-recommends", "libatomic1"], env=env, stdout=subprocess.DEVNULL)

    os.makedirs(LIB, exist_ok=True)
    if LIB not in sys.path:
        sys.path.insert(0, LIB)
    # Python remembers folders it has already looked in. Clear that so a fresh install is seen right away.
    sys.path_importer_cache.pop(LIB, None)
    importlib.invalidate_caches()
    try:
        import playwright.sync_api  # noqa: F401
        return
    except ImportError:
        pass
    log("installing the browser remote control (one time, about a minute)")
    subprocess.check_call([sys.executable, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--target", LIB, "playwright"])
    sys.path_importer_cache.pop(LIB, None)
    importlib.invalidate_caches()
    import playwright.sync_api  # noqa: F401


def address_owner(ip):
    """Who an internet address belongs to (provider, city), from a public lookup. Asked from the box itself."""
    request = urllib.request.Request("https://ipinfo.io/" + urllib.parse.quote(ip) + "/json", headers={"User-Agent": AGENT, "Accept": "application/json"})
    found = json.loads(urllib.request.urlopen(request, timeout=15).read().decode())
    place = ", ".join(part for part in [found.get("city"), found.get("region"), found.get("country")] if part)
    return " · ".join(part for part in [found.get("org") or "owner not listed", place, found.get("hostname") or ""] if part)[:280]


checked_addresses = {}
told_waiting = {}
ipapi_key_box = ""  # the IP-quality-gate key, read from the heartbeat each time; never stored on disk


def direct_ip():
    try:
        request = urllib.request.Request("https://api.ipify.org", headers={"User-Agent": AGENT})
        return urllib.request.urlopen(request, timeout=15).read().decode().strip()
    except Exception:
        return ""


def ensure_profile(label, secrets):
    """Each account has one Kameleo profile: one device identity plus its dedicated proxy. Create it once, keep it."""
    proxy = secrets["proxy"]
    proxy_choice = {
        "value": "http",
        "extra": {"host": proxy["host"], "port": int(proxy["port"]), "id": proxy.get("username") or "", "secret": proxy.get("password") or ""},
    }
    profile_id = secrets.get("kameleo_profile_id")
    if profile_id:
        try:
            kameleo("GET", "/profiles/" + profile_id)
            return profile_id
        except Exception:
            log("saved profile for " + label + " is not on this box. creating a new one.")
    query = urllib.parse.urlencode({"deviceType": "desktop", "osFamily": "windows", "browserProduct": "chrome"})
    fingerprints = kameleo("GET", "/fingerprints?" + query)
    if not fingerprints:
        raise RuntimeError("Kameleo returned no device identities to choose from.")
    chosen = random.choice(fingerprints[:25])
    profile = kameleo("POST", "/profiles/new", {
        "fingerprintId": chosen["id"],
        "name": "dicedrop-" + label,
        "proxy": proxy_choice,
        "storage": "local",
        "language": "en-US",
    })
    report(label, kameleo_profile_id=profile["id"], note="device identity created")
    return profile["id"]


# ---------------------------------------------------------------- Amazon sign-in

EMAIL = "#ap_email, #ap_email_login, input[name='email']"
PASSWORD = "#ap_password, input[name='password']"
OTP = "#auth-mfa-otpcode, input[name='otpCode']"
CAPTCHA = "#auth-captcha-image, #captchacharacters, form[action*='validateCaptcha'], iframe[src*='captcha']"
ERROR_BOX = "#auth-error-message-box, #auth-warning-message-box, .a-alert-error, #passkey-error-alert"
HOME_PAGE = "https://www.amazon.com/"
# Order history is only shown to a signed-in shopper; signed out, Amazon sends the browser to its sign-in page.
ACCOUNT_PAGE = "https://www.amazon.com/gp/your-account/order-history"
SITE_MARK = "amazon.com"
REQUIRE_GREETING = True


# ---------------------------------------------------------------- moving at a person's pace
# The worker used to work like a machine: the pointer jumped straight to the middle of each button, every key landed
# on the same beat, pages were never scrolled, and a whole order took about two minutes. These helpers make it work the
# way a person at the keyboard does: the pointer travels to a button along a curve and lands somewhere inside it, typing
# speeds up and slows down, pages get read (scrolled) before anything is pressed, and an order run takes its time.
human_state = threading.local()
pointer_at = {}


def pause(low=0.8, high=2.0):
    time.sleep(random.uniform(low, high) * float(getattr(human_state, "pace", 1.0)))


def human_move(page, x, y):
    """Moves the pointer to (x, y) the way a hand does: along a slight curve, faster in the middle, in many small steps."""
    start = pointer_at.get(id(page)) or (random.uniform(200, 900), random.uniform(120, 500))
    distance = ((x - start[0]) ** 2 + (y - start[1]) ** 2) ** 0.5
    steps = max(8, min(40, int(distance / random.uniform(18, 32))))
    bend = random.uniform(-0.18, 0.18) * distance
    middle = ((start[0] + x) / 2 - (y - start[1]) / max(distance, 1) * bend, (start[1] + y) / 2 + (x - start[0]) / max(distance, 1) * bend)
    for index in range(1, steps + 1):
        t = index / steps
        t = t * t * (3 - 2 * t)  # ease in and out
        px = (1 - t) ** 2 * start[0] + 2 * (1 - t) * t * middle[0] + t ** 2 * x
        py = (1 - t) ** 2 * start[1] + 2 * (1 - t) * t * middle[1] + t ** 2 * y
        page.mouse.move(px + random.uniform(-0.6, 0.6), py + random.uniform(-0.6, 0.6))
        time.sleep(random.uniform(0.004, 0.016))
    pointer_at[id(page)] = (x, y)
    if len(pointer_at) > 200:
        pointer_at.clear()


def humanize():
    """Once per worker: every click and every typed word, anywhere in the worker, goes through the person-like versions."""
    from playwright.sync_api import Locator

    if getattr(Locator, "_dd_human", False):
        return
    plain_click, plain_type = Locator.click, Locator.press_sequentially

    def click(self, **options):
        try:
            if getattr(human_state, "on", False) and not options.get("force") and "position" not in options:
                self.scroll_into_view_if_needed(timeout=min(int(options.get("timeout") or 5000), 5000))
                box = self.bounding_box(timeout=3000)
                if box and box["width"] > 8 and box["height"] > 8:
                    inside_x, inside_y = box["width"] * random.uniform(0.25, 0.75), box["height"] * random.uniform(0.3, 0.7)
                    human_move(self.page, box["x"] + inside_x, box["y"] + inside_y)
                    time.sleep(random.uniform(0.08, 0.35))
                    options["position"] = {"x": inside_x, "y": inside_y}
                    options.setdefault("delay", random.randint(45, 130))
        except Exception:
            options.pop("position", None)
        if "position" in options and not options.get("trial"):
            # If the chosen spot is covered by something, fall back to the plain click in the middle rather than fail.
            try:
                return plain_click(self, **dict(options, timeout=min(int(options.get("timeout") or 8000), 8000)))
            except Exception:
                options.pop("position", None)
        return plain_click(self, **options)

    def press_sequentially(self, text, **options):
        if not getattr(human_state, "on", False) or len(text) < 3:
            return plain_type(self, text, **options)
        base = int(options.get("delay") or 90)
        position = 0
        while position < len(text):
            size = random.randint(1, 5)
            chunk, position = text[position:position + size], position + size
            plain_type(self, chunk, **dict(options, delay=max(25, int(base * random.uniform(0.55, 1.6)))))
            if position < len(text) and random.random() < 0.22:
                time.sleep(random.uniform(0.25, 0.9))  # a glance away, the way people type

    Locator.click, Locator.press_sequentially, Locator._dd_human = click, press_sequentially, True


def look_around(page, low=2, high=5):
    """Reads the page the way a shopper does before pressing anything: scrolls down in a few goes, pauses, comes back up."""
    if not getattr(human_state, "on", False):
        return
    try:
        human_move(page, random.uniform(300, 900), random.uniform(250, 550))
        travelled = 0
        for _ in range(random.randint(low, high)):
            step = random.randint(280, 760)
            page.mouse.wheel(0, step)
            travelled += step
            time.sleep(random.uniform(0.7, 2.6))
        if random.random() < 0.5:
            page.mouse.wheel(0, -random.randint(150, 400))
            time.sleep(random.uniform(0.5, 1.5))
        page.evaluate("window.scrollTo({top: 0, behavior: 'smooth'})")
        time.sleep(random.uniform(0.8, 1.8))
    except Exception:
        pass


def first_visible(page, selector):
    """The first match that is actually on screen. A selector list can match hidden fields first, so check each one."""
    try:
        matches = page.locator(selector)
        for index in range(min(matches.count(), 8)):
            candidate = matches.nth(index)
            if candidate.is_visible():
                return candidate
    except Exception:
        pass
    return None


def visible(page, selector):
    return first_visible(page, selector) is not None


def human_type(page, selector, text):
    field = first_visible(page, selector) or page.locator(selector).first
    field.click()
    pause(0.2, 0.6)
    field.fill("")
    field.press_sequentially(text, delay=random.randint(70, 150))
    pause(0.3, 0.9)
    return field


def typed_length(field):
    try:
        return len(field.input_value(timeout=2000))
    except Exception:
        return -1


def type_checked(page, selector, text):
    """Types into a field and confirms the text is really in it before anything is submitted.
    Amazon sometimes redraws the sign-in page a moment after it appears, which wipes anything typed too early."""
    how = "keys"
    field = None
    for attempt in range(3):
        try:
            page.wait_for_load_state("networkidle", timeout=12000)
        except Exception:
            pass
        pause(1.0, 2.0)
        field = human_type(page, selector, text)
        pause(0.8, 1.4)
        if typed_length(field) == len(text):
            return field, how + (" (try " + str(attempt + 1) + ")" if attempt else "")
        pause(1.5, 2.5)
    # Last resort: place the text straight into whichever matching field will hold it.
    try:
        matches = page.locator(selector + ", input[type='password']") if "password" in selector else page.locator(selector)
        for index in range(min(matches.count(), 8)):
            candidate = matches.nth(index)
            if not candidate.is_visible():
                continue
            candidate.click()
            candidate.fill(text)
            pause(0.5, 1.0)
            if typed_length(candidate) == len(text):
                return candidate, "direct fill"
    except Exception:
        pass
    return field, "not accepted by the field"


def moved_on(page, field, before, seconds):
    """Waits for the page to react to a submit: a new address, the field going away, or an Amazon message appearing."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            if page.url != before:
                return True
            if not field.is_visible():
                return True
            if first_visible(page, ERROR_BOX) is not None or first_visible(page, CAPTCHA) is not None:
                return True
        except Exception:
            return True  # the page is navigating
        time.sleep(0.5)
    return False


def submit(page, field, buttons):
    """Submit once, the way a person does: press Enter and wait for Amazon to answer.
    Only if nothing at all happens is the button clicked. Sending the form twice makes Amazon discard it."""
    before = page.url
    try:
        field.press("Enter")
    except Exception:
        pass
    if moved_on(page, field, before, 25):
        return "enter"
    how = "enter (no reaction)"
    if click_first(page, buttons):
        how = "enter, then button after 25s of nothing"
        if moved_on(page, field, before, 20):
            return how
    try:
        field.evaluate("(el) => { const f = el.closest('form'); if (f && f.requestSubmit) f.requestSubmit(); }")
        how += ", then asked the form to send itself"
        moved_on(page, field, before, 20)
    except Exception:
        pass
    return how


def click_first(page, selectors):
    for selector in selectors:
        target = first_visible(page, selector)
        if target is not None:
            target.click()
            return True
    return False


def snap(page):
    if current_job.get("shot"):
        return current_job["shot"]
    try:
        whole = bool(current_job.get("whole_page"))
        return base64.b64encode(page.screenshot(type="jpeg", quality=38 if whole else 45, full_page=whole)).decode()
    except Exception:
        return ""


page_events = []

LOOK_JS = """() => {
  const pw = document.querySelector('#ap_password, input[name=password]');
  const form = pw ? pw.closest('form') : null;
  const shown = (e) => e.offsetParent !== null;
  const btns = [...document.querySelectorAll('input[type=submit],button,[role=button],.a-button-input')].filter(shown).slice(0, 7)
    .map((e) => e.tagName + '#' + e.id + '[' + (e.type || '') + '] ' + (e.innerText || e.value || e.getAttribute('aria-labelledby') || '').trim().slice(0, 28));
  return {
    form: form ? { id: form.id, name: form.name, action: (form.getAttribute('action') || '').slice(0, 70), method: form.method } : null,
    field: pw ? { id: pw.id, type: pw.type, disabled: pw.disabled, readonly: pw.readOnly } : null,
    focus: document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id : '',
    buttons: btns,
    dialogs: document.querySelectorAll('[role=dialog],.a-popover-modal,.a-modal-scroller').length,
    frames: window.frames.length,
    webdriver: navigator.webdriver === true,
    cookies: navigator.cookieEnabled,
    scripts: document.scripts.length,
  };
}"""


def watch(page):
    """Keep a short list of page errors and failed downloads, so a stall can be explained without seeing the screen."""
    del page_events[:]

    def note(kind, text):
        if len(page_events) < 12:
            page_events.append(kind + ": " + " ".join(str(text).split())[:110])

    try:
        page.on("pageerror", lambda error: note("script error", error))
        page.on("requestfailed", lambda request: note("failed", request.url.split("?")[0][-70:] + " " + str(request.failure or "")))
        page.on("console", lambda message: note("console", message.text) if message.type == "error" else None)
    except Exception:
        pass


def look(page):
    try:
        found = json.dumps(page.evaluate(LOOK_JS))[:700]
    except Exception as failure:
        found = "could not inspect: " + str(failure)[:80]
    return " | inspection: " + found + " | events: " + ("; ".join(page_events) if page_events else "none")


FIELDS_JS = """() => {
  const shown = (e) => e.offsetParent !== null;
  const fields = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(shown).slice(0, 22)
    .map((e) => e.tagName.toLowerCase() + '#' + e.id + '(' + (e.name || '').slice(0, 45) + ')');
  const buttons = [...document.querySelectorAll('input[type=submit],button,[role=button],a.a-button-text')].filter(shown).slice(0, 10)
    .map((e) => '#' + e.id + ' ' + (e.innerText || e.value || e.getAttribute('aria-labelledby') || '').trim().slice(0, 30));
  return { at: location.pathname.slice(0, 70), title: document.title.slice(0, 60), fields, buttons };
}"""


def describe(page, words=160):
    """What the page is, in a form that can be fixed from: where it is, what it says, and which fields and buttons it shows."""
    try:
        found = json.dumps(page.evaluate(FIELDS_JS))[:1300]
    except Exception as failure:
        found = "could not inspect: " + str(failure)[:80]
    return " The page says: " + page_words(page, words) + " | inspection: " + found


def redeem_message(page):
    """What Amazon's alert box says on the redeem page (success, already applied, not valid, try again later)."""
    try:
        text = page.evaluate(
            "() => Array.from(document.querySelectorAll(\".a-alert-content, .a-alert-heading, [role='alert'], "
            "#gc-redemption-error-message, [id*='redemption' i][id*='error' i], [class*='redeem' i][class*='error' i], "
            "[class*='success' i]\")).filter(n => n.offsetParent !== null).map(n => (n.innerText || '').trim())"
            ".filter(Boolean).join(' · ')")
        return " ".join((text or "").split())[:400]
    except Exception:
        return ""


def page_words(page, limit=220):
    """A short, readable sample of what the page says, so a stop can explain itself."""
    try:
        text = " ".join(page.locator("body").first.inner_text(timeout=4000).split())
        return text[:limit]
    except Exception:
        return ""


NET_RETRY = ("ERR_FAILED", "ERR_TIMED_OUT", "ERR_CONNECTION", "ERR_NETWORK", "ERR_ABORTED",
             "ERR_EMPTY_RESPONSE", "ERR_NAME_NOT_RESOLVED", "ERR_ADDRESS_UNREACHABLE",
             "ERR_PROXY_CONNECTION_FAILED", "ERR_TUNNEL_CONNECTION_FAILED", "ERR_SOCKS_CONNECTION_FAILED",
             "ERR_HTTP2_PROTOCOL_ERROR", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED")


def nav(page, url, wait_until="domcontentloaded", timeout=60000, tries=3):
    """Load a URL, reloading a few times on a transient network/proxy error (the page just didn't load —
    net::ERR_FAILED and friends). Amazon over a mobile proxy drops connections; a reload almost always
    succeeds on the next try. A non-network error (or the last try) is raised as normal."""
    last = None
    for attempt in range(tries):
        try:
            page.goto(url, wait_until=wait_until, timeout=timeout)
            return
        except Exception as failure:
            last = failure
            msg = str(failure)
            if attempt < tries - 1 and any(code in msg for code in NET_RETRY):
                hit = next((c for c in NET_RETRY if c in msg), "net")
                log("nav: " + str(url)[:60] + " failed (" + hit + "); reloading, try " + str(attempt + 2) + " of " + str(tries))
                pause(2.0, 4.0)
                continue
            raise
    if last:
        raise last


def amazon_sign_in(page, label, secrets, start_url=None):
    """Walks Amazon's sign-in screens one at a time. Returns (state, error text).
    start_url (used by order checks) opens that page first instead of the amazon.com home and account
    pages: if the account is still signed in the page just loads and the check skips two page loads. If the
    session has lapsed Amazon sends it to the sign-in screen and the walk below takes over exactly as normal."""
    if start_url:
        nav(page, start_url)
        pause(1.0, 2.0)
    else:
        nav(page, HOME_PAGE)
        pause(2.0, 4.0)
        nav(page, ACCOUNT_PAGE)
        pause(1.5, 3.0)

    entered_password = False
    entered_code = False
    steps = []
    for _ in range(10):
        url = page.url
        if visible(page, CAPTCHA):
            return "verification", "Amazon is showing a picture puzzle. Solve it once through the box's screen viewer."
        if human_check(page):
            # A plain "tick the box to continue" checkpoint: the worker ticks it and carries on.
            if pass_human_checkbox(page):
                try:
                    report(label, robot_check=False)
                except Exception:
                    pass
                pause(1.0, 2.0)
                continue
            try:
                report(label, robot_check=True)
            except Exception:
                pass
            return "verification", "Amazon is asking this account to confirm a person is there (\"I am human\"). Open its browser and answer it."

        if "/ap/" not in url and SITE_MARK in url and not visible(page, EMAIL) and not visible(page, PASSWORD):
            greeting = ""
            try:
                greeting = page.locator("#nav-link-accountList-nav-line-1").first.inner_text(timeout=3000).strip().lower()
            except Exception:
                pass
            if REQUIRE_GREETING and "sign in" in greeting:
                return "needs_sign_in", "Amazon opened a page without the account's name on it, so sign-in could not be confirmed."
            if current_job.get("text", "").startswith("signing in"):
                try:
                    report(label, robot_check=False)  # a sign-in check found Amazon normal: the "confirm a person" flag comes off
                except Exception:
                    pass
            return "signed_in", ""

        if visible(page, ERROR_BOX):
            message = " ".join(first_visible(page, ERROR_BOX).inner_text().split())[:200]
            if entered_password or entered_code:
                return "needs_sign_in", "Amazon said: " + message

        if visible(page, OTP):
            if not secrets.get("totp_enabled"):
                return "verification", "Amazon asked for a two-step code and this account has no key saved."
            code = call("/api/worker/v1/totp", {"account": label})
            if int(code.get("expires_in", 30)) < 6:
                time.sleep(int(code.get("expires_in", 5)) + 1)
                code = call("/api/worker/v1/totp", {"account": label})
            report(label, note="entering the two-step code")
            if visible(page, "#auth-mfa-remember-device"):
                try:
                    page.locator("#auth-mfa-remember-device").first.check()
                except Exception:
                    pass
            field, how = type_checked(page, OTP, code["code"])
            steps.append("code by " + how + ":" + submit(page, field, ["#auth-signin-button", "input[type='submit']", "button[type='submit']"]))
            entered_code = True
        elif visible(page, PASSWORD):
            report(label, note="entering the password")
            if len([step for step in steps if step.startswith("password")]) >= 2:
                return "needs_sign_in", "Amazon stayed on the password page (" + ", ".join(steps) + "). The page says: " + page_words(page, 120) + look(page)
            if visible(page, "input[name='rememberMe']"):
                try:
                    page.locator("input[name='rememberMe']").first.check()
                except Exception:
                    pass
            field, how = type_checked(page, PASSWORD, secrets["password"])
            typed = typed_length(field)
            if typed != len(secrets["password"]):
                return "needs_sign_in", "The password field would not take the password (" + str(typed) + " of " + str(len(secrets["password"])) + " characters, " + how + "). The page says: " + page_words(page)
            steps.append("password typed " + str(typed) + " of " + str(len(secrets["password"])) + " by " + how + ", sent by " + submit(page, field, ["#signInSubmit", "input[type='submit']", "button[type='submit']"]))
            entered_password = True
        elif visible(page, EMAIL):
            report(label, note="entering the email")
            steps.append("email")
            if steps.count("email") > 2:
                return "needs_sign_in", "Amazon did not move past the email step. The page says: " + page_words(page)
            human_type(page, EMAIL, secrets["login_email"])
            click_first(page, ["input#continue", "#continue input", "#continue", "input[type='submit']"])
        elif click_first(page, ["#ap-account-fixup-phone-skip-link", "a#ap-account-fixup-phone-skip-link", "#auth-account-fixup-skip-link"]):
            pass
        elif steps.count("picked the account") < 2 and pick_saved_account(page, secrets):
            report(label, note="choosing the account on Amazon's Switch accounts page")
            steps.append("picked the account")
        elif "/ap/cvf" in url or "/ap/challenge" in url:
            return "verification", "Amazon wants extra verification (a code by email or text, or an approval tap)."
        else:
            title = ""
            try:
                title = page.title()[:80]
            except Exception:
                pass
            return "needs_sign_in", "Stopped on a page the worker does not know yet: " + title + ". The page says: " + page_words(page)

        pause(1.5, 2.5)
        try:
            page.wait_for_load_state("load", timeout=45000)
        except Exception:
            pass
        pause(2.0, 4.0)

    return "needs_sign_in", "Amazon kept asking for more steps (" + ", ".join(steps[-6:]) + "). The page says: " + page_words(page)


ERR_FILE = "/app/driver-errors.log"


def capture_stderr():
    """Send low-level error output to a file during a job, so the reason for a crash can be reported to DiceDrop."""
    with stderr_guard:
        stderr_users[0] += 1
        if stderr_users[0] > 1:
            return None
        try:
            saved = os.dup(2)
            handle = os.open(ERR_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.dup2(handle, 2)
            os.close(handle)
            stderr_users[1] = saved
            return saved
        except Exception:
            stderr_users[1] = None
            return None


def restore_stderr(saved):
    detail = ""
    with stderr_guard:
        stderr_users[0] = max(0, stderr_users[0] - 1)
        try:
            with open(ERR_FILE, "r", errors="replace") as handle:
                detail = " ".join(handle.read().split())[-500:]
        except Exception:
            pass
        if stderr_users[0] == 0 and stderr_users[1] is not None:
            try:
                os.dup2(stderr_users[1], 2)
                os.close(stderr_users[1])
            except Exception:
                pass
            stderr_users[1] = None
    return detail


# ---------------------------------------------------------------- Multilogin (a second browser engine)
#
# An account can run on Multilogin instead of Kameleo: the worker then opens the account's existing Multilogin
# profile (the one already used by hand, with its cookies and its proxy saved inside it) and drives that.
# The Multilogin agent is installed inside this worker's container the first time it is needed.

MLX_API = "https://api.multilogin.com"
MLX_LAUNCHER = "https://launcher.mlx.yt:45001"
MLX_DEB = "https://mlxdists.s3.eu-west-3.amazonaws.com/mlx/latest/multiloginx-amd64.deb"
mlx_state = {"token": "", "at": 0.0, "agent": None, "screen": None, "down_at": 0.0}
mlx_guard = threading.Lock()


def mlx_request(method, url, body=None, token="", timeout=90):
    import ssl

    headers = {"Accept": "application/json", "Content-Type": "application/json", "User-Agent": AGENT}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers=headers, method=method)
    contexts = [None]
    if url.startswith(MLX_LAUNCHER):
        contexts.append(ssl._create_unverified_context())  # the launcher is this box itself (127.0.0.1)
    last = None
    for context in contexts:
        try:
            with urllib.request.urlopen(request, timeout=timeout, context=context) as response:
                raw = response.read().decode()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as error:
            detail = error.read().decode()[:400]
            raise RuntimeError("Multilogin answered " + str(error.code) + ": " + detail)
        except urllib.error.URLError as error:
            last = error
            if "CERTIFICATE" not in str(error).upper() and "SSL" not in str(error).upper():
                break
    raise ConnectionError(str(last))


def mlx_token(fresh=False):
    import hashlib

    if mlx_state["token"] and not fresh and time.time() - mlx_state["at"] < 20 * 60:
        return mlx_state["token"]
    creds = call("/api/worker/v1/multilogin", {})
    if not creds.get("email") or not creds.get("password"):
        raise Stop("No Multilogin sign-in is saved. Add it in DiceDrop under Settings > multilogin.")
    try:
        reply = mlx_request("POST", MLX_API + "/user/signin", {"email": creds["email"], "password": hashlib.md5(creds["password"].encode()).hexdigest()})
    except RuntimeError as failure:
        raise Stop("Multilogin did not accept the saved sign-in. " + str(failure)[:200])
    token = (reply.get("data") or {}).get("token") or ""
    if not token:
        raise Stop("Multilogin sign-in gave no token: " + json.dumps(reply)[:200])
    mlx_state.update({"token": token, "at": time.time()})
    return token


def mlx_launcher_up():
    try:
        with socket.create_connection(("127.0.0.1", 45001), timeout=2):
            return True
    except Exception:
        return False


def ensure_graphics():
    """The VPS has no graphics card, so the browser reported no graphics at all, unlike the same profile on a normal
    computer. This installs the software graphics libraries once, so the browser can draw the way it does elsewhere."""
    marker = "/var/lib/dicedrop-graphics-0"
    if os.path.exists(marker):
        return
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    try:
        subprocess.call(["apt-get", "update", "-qq"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for name in ("libgl1", "libgl1-mesa-dri", "libglx-mesa0", "libegl1", "libgles2", "libvulkan1", "mesa-vulkan-drivers"):
            subprocess.call(["apt-get", "install", "-y", "-qq", "--no-install-recommends", name], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        open(marker, "w").write("installed")
        log("graphics libraries installed on this box")
    except Exception as failure:
        log("could not install the graphics libraries: " + str(failure)[:160])


def ensure_mlx_agent():
    """Installs (once) and starts Multilogin's agent in this container, on a virtual screen."""
    import shutil

    with mlx_guard:
        ensure_graphics()
        if mlx_launcher_up():
            mlx_state["down_at"] = 0.0
            return
        env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
        tool = shutil.which("mlx")
        if not tool or not shutil.which("Xvfb"):
            log("installing Multilogin on this box (one time, a few minutes)")
            subprocess.call(["apt-get", "update", "-qq"], env=env, stdout=subprocess.DEVNULL)
            wanted = ["xvfb", "ca-certificates", "libnss3", "libatk1.0-0", "libatk-bridge2.0-0", "libcups2", "libdrm2", "libgbm1", "libxkbcommon0",
                      "libxcomposite1", "libxdamage1", "libxfixes3", "libxrandr2", "libpango-1.0-0", "libcairo2", "libgtk-3-0", "fonts-liberation", "xdg-utils", "procps"]
            subprocess.call(["apt-get", "install", "-y", "-qq", "--no-install-recommends"] + wanted, env=env, stdout=subprocess.DEVNULL)
            for sound in ("libasound2", "libasound2t64"):
                if subprocess.call(["apt-get", "install", "-y", "-qq", "--no-install-recommends", sound], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0:
                    break
            package = "/tmp/multiloginx.deb"
            request = urllib.request.Request(MLX_DEB, headers={"User-Agent": AGENT})
            with urllib.request.urlopen(request, timeout=600) as response, open(package, "wb") as out:
                shutil.copyfileobj(response, out)
            done = subprocess.run(["apt-get", "install", "-y", "-qq", package], env=env, capture_output=True, text=True)
            if done.returncode != 0:
                log("Multilogin package install said: " + (done.stderr or done.stdout)[-400:])
            tool = shutil.which("mlx")
            if not tool:
                for folder in ("/usr/bin", "/usr/local/bin", "/opt/mlx", "/opt/multilogin", "/opt/Multilogin"):
                    for name in ("mlx", "agent.bin", "mlx-agent"):
                        if os.path.exists(os.path.join(folder, name)):
                            tool = os.path.join(folder, name)
            if not tool:
                raise Stop("Multilogin was downloaded but its program was not found on the box. " + (done.stderr or done.stdout)[-300:])
        if mlx_state["screen"] is None or mlx_state["screen"].poll() is not None:
            # After a full VPS reboot the virtual screen is gone but a stale lock can survive and block Xvfb :99
            # from starting again (which leaves Multilogin with no display). Clear it first so the display comes back.
            for stale in ("/tmp/.X99-lock", "/tmp/.X11-unix/X99"):
                try:
                    os.remove(stale)
                except Exception:
                    pass
            mlx_state["screen"] = subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(1.5)
        log("starting the Multilogin agent")
        out = open("/tmp/mlx-agent.log", "ab")
        mlx_state["agent"] = subprocess.Popen([tool], env=dict(os.environ, DISPLAY=":99", HOME=os.environ.get("HOME") or "/root"), stdout=out, stderr=out)
        for _ in range(120):
            if mlx_launcher_up():
                mlx_state["down_at"] = 0.0
                time.sleep(3)
                return
            if mlx_state["agent"].poll() is not None:
                break
            time.sleep(1)
        tail = ""
        try:
            tail = open("/tmp/mlx-agent.log", "rb").read()[-500:].decode(errors="replace")
        except Exception:
            pass
        # Flag this box's Multilogin as down so DiceDrop stops routing orders here until it recovers.
        mlx_state["down_at"] = time.time()
        raise Stop("The Multilogin agent did not start on this box. " + " ".join(tail.split())[-400:])


def mlx_find(label, secrets):
    """The folder and profile ids of the account's Multilogin profile, found once by its name (or given as an id)."""
    import re

    if secrets.get("mlx_profile_id") and secrets.get("mlx_folder_id"):
        return secrets["mlx_folder_id"], secrets["mlx_profile_id"]
    wanted = (secrets.get("mlx_profile") or "").strip()
    if not wanted:
        raise Stop("No Multilogin profile is named for this account.")
    uuid = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
    both = re.fullmatch(r"\s*(" + uuid + r")\s*[/ ,]\s*(" + uuid + r")\s*", wanted)
    if both:
        folder, profile = both.group(1), both.group(2)
    else:
        try:
            reply = mlx_request("POST", MLX_API + "/profile/search", {"is_removed": False, "limit": 100, "offset": 0, "search_text": "" if re.fullmatch(uuid, wanted) else wanted,
                                                                      "storage_type": "all", "order_by": "created_at", "sort": "asc"}, token=mlx_token())
        except RuntimeError as failure:
            raise Stop("Multilogin could not search for the profile \"" + wanted + "\". " + str(failure)[:260])
        rows = (reply.get("data") or {}).get("profiles") or []
        match = [r for r in rows if str(r.get("id", "")).lower() == wanted.lower() or str(r.get("name", "")).strip().lower() == wanted.lower()]
        if len(match) != 1:
            names = ", ".join(str(r.get("name")) for r in rows[:12])
            raise Stop(("No Multilogin profile is named \"" + wanted + "\"." if not match else "More than one Multilogin profile is named \"" + wanted + "\".")
                       + (" Profiles found: " + names if names else " The search came back empty: " + json.dumps(reply)[:200]))
        folder, profile = str(match[0].get("folder_id") or ""), str(match[0].get("id") or "")
        if not folder or not profile:
            raise Stop("Multilogin's answer for \"" + wanted + "\" has no folder or profile id: " + json.dumps(match[0])[:260])
    report(label, mlx_profile_id=profile, mlx_folder_id=folder, note="Multilogin profile found")
    return folder, profile


def mlx_start(label, secrets):
    """Starts the account's Multilogin profile on this box. Returns (profile id, the address the remote control connects to)."""
    ensure_mlx_agent()
    folder, profile = mlx_find(label, secrets)
    address = MLX_LAUNCHER + "/api/v2/profile/f/" + folder + "/p/" + profile + "/start?automation_type=playwright&headless_mode=false"
    reply = None
    for attempt in range(3):
        try:
            reply = mlx_request("GET", address, token=mlx_token(fresh=attempt > 0), timeout=180)
            break
        except RuntimeError as failure:
            text = str(failure)
            log("Multilogin start for " + label + " (try " + str(attempt + 1) + " of 3): " + text[:300])
            busy = any(word in text.lower() for word in ("already", "running", "locked", "lock", "in use", "another device", "opened"))
            if attempt == 2:
                if busy:
                    # The profile is open somewhere else (most likely by hand on the operator's computer). Nothing is wrong:
                    # the worker leaves it alone and comes back later.
                    current_job["in_use"] = True
                    try:
                        report(label, in_use=True, error="Its Multilogin browser is open on another computer. The worker waits until it is closed there.")
                    except Exception:
                        pass
                    raise Stop("The Multilogin browser for " + label + " is open on another computer, so the worker left it alone.")
                raise Stop("Multilogin could not start the profile for " + label + ". " + text[:300])
            if busy and attempt == 0:
                mlx_stop(profile)  # clears a copy left open on this box; it cannot close one on another computer
            time.sleep(6)
        except ConnectionError as failure:
            raise Stop("The Multilogin agent on this box is not answering. " + str(failure)[:200])
    current_job["in_use"] = False
    port = (reply.get("data") or {}).get("port")
    if not port:
        raise Stop("Multilogin started the profile but gave no connection port: " + json.dumps(reply)[:260])
    return profile, "http://127.0.0.1:" + str(port)


def mlx_stop(profile):
    try:
        mlx_request("GET", MLX_LAUNCHER + "/api/v1/profile/stop/p/" + profile, token=mlx_token(), timeout=90)
    except Exception as failure:
        log("could not stop the Multilogin profile cleanly: " + str(failure)[:200])


def _recvn(sock, n):
    """Read exactly n bytes from a socket (SOCKS5 control messages are tiny but can arrive in pieces)."""
    data = b""
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            break
        data += chunk
    return data


def _socks5_https_get(host, port, user, pwd, target_host, path):
    """Tunnel an HTTPS GET to target_host through a SOCKS5 proxy (with username/password auth, RFC 1929).
    Pure stdlib — the worker image has no curl and Playwright can't auth SOCKS5. Returns the raw response text."""
    sock = socket.create_connection((host, int(port)), timeout=30)
    try:
        # greet, offering username/password (0x02) and no-auth (0x00)
        sock.sendall(b"\x05\x02\x00\x02")
        hello = _recvn(sock, 2)
        if len(hello) < 2:
            raise Stop("socks5 proxy gave no greeting")
        if hello[1] == 0x02:
            u, p = user.encode(), pwd.encode()
            sock.sendall(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
            ar = _recvn(sock, 2)
            if len(ar) < 2 or ar[1] != 0x00:
                raise Stop("socks5 proxy rejected the username/password")
        elif hello[1] != 0x00:
            raise Stop("socks5 proxy wants auth method " + str(hello[1]) + ", which isn't supported")
        # CONNECT to target_host:443 as a domain name
        th = target_host.encode()
        sock.sendall(b"\x05\x01\x00\x03" + bytes([len(th)]) + th + (443).to_bytes(2, "big"))
        rep = _recvn(sock, 4)
        if len(rep) < 4 or rep[1] != 0x00:
            raise Stop("socks5 CONNECT failed (reply " + (str(rep[1]) if len(rep) > 1 else "short") + ")")
        atyp = rep[3]
        if atyp == 0x01:
            _recvn(sock, 6)
        elif atyp == 0x03:
            ln = _recvn(sock, 1)
            _recvn(sock, (ln[0] if ln else 0) + 2)
        elif atyp == 0x04:
            _recvn(sock, 18)
        # TLS over the tunnel, then a plain HTTP/1.1 GET
        tls = ssl.create_default_context().wrap_socket(sock, server_hostname=target_host)
        tls.sendall(("GET " + path + " HTTP/1.1\r\nHost: " + target_host +
                     "\r\nUser-Agent: dd-worker\r\nAccept: application/json\r\nConnection: close\r\n\r\n").encode())
        buf = b""
        while True:
            chunk = tls.recv(8192)
            if not chunk:
                break
            buf += chunk
            if len(buf) > 262144:
                break
        return buf.decode(errors="replace")
    finally:
        try:
            sock.close()
        except Exception:
            pass


def _proxy_get_json(proxy, target, path):
    """GET https://<target><path> through the proxy and parse the JSON body. `proxy` is Multilogin's
    parameters.proxy shape {host, port, username, password, type}."""
    host = proxy.get("host")
    if not host:
        raise Stop("no external proxy host")
    port = proxy.get("port") or 0
    user = str(proxy.get("username") or "")
    pwd = str(proxy.get("password") or "")
    if str(proxy.get("type", "")).lower().startswith("socks"):
        raw = _socks5_https_get(host, port, user, pwd, target, path)
    else:
        auth = (user + ":" + pwd + "@") if user else ""
        purl = "http://" + auth + str(host) + ":" + str(port)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": purl, "https": purl}))
        req = urllib.request.Request("https://" + target + path, headers={"User-Agent": "dd-worker"})
        raw = opener.open(req, timeout=30).read().decode(errors="replace")
    if "{" not in raw or "}" not in raw:
        raise Stop("no JSON from " + target + " through the proxy (" + raw[:120] + ")")
    return json.loads(raw[raw.index("{"):raw.rindex("}") + 1])


def ipapi_check(proxy, key):
    """Checks one IP's quality through a proxy with ipapi.is (a paid call — counts against the budget)."""
    return _proxy_get_json(proxy, "api.ipapi.is", "/?key=" + key)


def proxy_exit_ip(proxy):
    """Reads just the current exit IP through the proxy, free (ipify — no ipapi.is credit). Used to skip the
    paid quality check when the IP hasn't changed since it was last cleared."""
    return (_proxy_get_json(proxy, "api.ipify.org", "/?format=json") or {}).get("ip")


def ip_verdict(d):
    """Turns an ipapi.is response into the gate's summary. PASS only if none of the five flags are set."""
    co = d.get("company") or {}
    loc = d.get("location") or {}
    asn = d.get("asn") or {}
    flags = {k: bool(d.get(k)) for k in ("is_proxy", "is_datacenter", "is_vpn", "is_tor", "is_abuser")}
    return {
        "ip": d.get("ip"), "carrier": co.get("name") or asn.get("org"),
        "is_mobile": d.get("is_mobile"),
        "city": loc.get("city"), "region": loc.get("state"), "timezone": loc.get("timezone"),
        "flags": flags, "pass": not any(flags.values()),
    }


def rotate_sid(username):
    """Give a Multilogin mobile-proxy username a fresh session token, which the proxy honours as a new IP.
    The username looks like '…-type-mobile-sid-zADoMemg-filter-medium'; we swap the -sid-XXXX part."""
    token = "".join(random.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(8))
    if re.search(r"-sid-[^-]+", username or ""):
        return re.sub(r"-sid-[^-]+", "-sid-" + token, username)
    return (username or "") + "-sid-" + token


def mlx_set_proxy(pid, name, params, new_username):
    """Write a changed session username onto a profile so it launches on that vetted IP. POST /profile/update
    with the profile's OWN name + full parameters (so every required field/flag is present), changing only
    proxy.username and forcing proxy_masking=custom so our session token is honoured."""
    params = dict(params or {})
    proxy = dict(params.get("proxy") or {})
    proxy["username"] = new_username
    proxy.setdefault("password", "")
    params["proxy"] = proxy
    flags = dict(params.get("flags") or {})
    flags["proxy_masking"] = "custom"
    params["flags"] = flags
    try:
        mlx_request("POST", MLX_API + "/profile/update", {"profile_id": pid, "name": name or "profile", "parameters": params}, token=mlx_token())
        return "/profile/update"
    except Exception as failure:
        raise Stop("could not write the proxy to the profile via /profile/update: " + str(failure)[:220])


def _fresh_sid():
    return "".join(random.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(8))


def mlx_build_mobile_username(template_username, spec):
    """Build a Multilogin mobile-proxy username from a known-good one: keep the account prefix, set
    country/region/city/isp (carrier) from the spec, mobile type, and a fresh session id."""
    prefix = (template_username or "").split("-country-")[0]
    tok = lambda s: re.sub(r"[^a-z0-9]+", "_", (s or "").strip().lower()).strip("_")
    parts = [prefix, "country-" + (tok(spec.get("country")) or "us")]
    # region/city/isp are optional and only added when the spec gives them — a country-only target (e.g. Israel)
    # must not inherit a US region/city.
    if spec.get("region"):
        parts.append("region-" + tok(spec.get("region")))
    if spec.get("city"):
        parts.append("city-" + tok(spec.get("city")))
    if spec.get("isp"):
        parts.append("isp-" + str(spec.get("isp")).strip())
    parts.append("type-mobile")
    parts.append("sid-" + _fresh_sid())
    parts.append("filter-medium")
    return "-".join(parts)


def mlx_create_profile(name, spec):
    """Create a new Multilogin profile (macOS Mimic + mobile proxy) modeled on a template profile's folder,
    core version and proxy account. The fingerprint is left for Multilogin to generate fresh per profile, so
    the fifty browsers don't share one fingerprint. Returns (profile_id, profile_name)."""
    spec = spec or {}
    template = (spec.get("template") or "").strip()
    if not template:
        raise Stop("No template profile is set to model new browsers on (Settings > multilogin template).")
    folder, tpid = mlx_find(template, {"mlx_profile": template})
    meta = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [tpid]}, token=mlx_token())
    tprof = (((meta.get("data") or {}).get("profiles") or [{}])[0])
    tparams = tprof.get("parameters") or {}
    tproxy = tparams.get("proxy") or {}
    if not tproxy.get("username") or not tproxy.get("host"):
        raise Stop("The template profile \"" + template + "\" has no Multilogin mobile proxy to model from.")
    new_user = mlx_build_mobile_username(tproxy.get("username"), spec)
    body = {
        "name": name,
        "folder_id": folder,
        "browser_type": tprof.get("browser_type") or "mimic",
        "os_type": spec.get("os") or "macos",
        "parameters": {
            "flags": {"proxy_masking": "custom"},
            "storage": {"is_local": False, "save_service_worker": True},
            "proxy": {
                "type": tproxy.get("type") or "socks5",
                "host": tproxy.get("host"),
                "port": tproxy.get("port"),
                "username": new_user,
                "password": tproxy.get("password") or "0",
            },
        },
    }
    if tprof.get("core_version"):
        body["core_version"] = tprof.get("core_version")
    reply = mlx_request("POST", MLX_API + "/profile/create", body, token=mlx_token())
    data = reply.get("data") or {}
    new_id = ""
    if isinstance(data.get("ids"), list) and data.get("ids"):
        new_id = str(data["ids"][0])
    elif data.get("id"):
        new_id = str(data.get("id"))
    if not new_id:
        # The create succeeded but gave no id in the body — find it by its unique name instead.
        try:
            _folder, new_id = mlx_find(name, {"mlx_profile": name})
        except Exception:
            raise Stop("Multilogin did not return a new profile id: " + json.dumps(reply)[:220])
    return new_id, name


def proxy_data_left_gb():
    """How much proxy data Multilogin says the account has left, in GB. None when it cannot be read."""
    try:
        request = urllib.request.Request("https://profile-proxy.multilogin.com/v1/user",
            headers={"Accept": "application/json", "Authorization": "Bearer " + mlx_token(), "User-Agent": AGENT})
        with urllib.request.urlopen(request, timeout=20) as response:
            body = json.loads(response.read().decode(errors="replace") or "{}")
        traffic = body.get("traffic")
        if traffic is None and isinstance(body.get("data"), dict):
            traffic = body["data"].get("traffic")
        return round(float(traffic) / 1e9, 2) if traffic is not None else None
    except Exception:
        return None


def proxy_fail_reason(proxy, username, home_carrier, home_region):
    """Says in plain words WHY no IP could be read for an account, instead of a bare "couldn't read the proxy":
    out of data, no exits for this carrier / city, or the proxy not answering at all. Checks nothing on Amazon."""
    left = proxy_data_left_gb()
    if left is not None and left < 0.1:
        return "NO PROXY DATA · the Multilogin proxy plan is used up (" + str(left) + " GB left). Add data; nothing can open until then."
    data_note = (" Data is fine (" + str(left) + " GB left).") if left is not None else ""
    where = (home_region or "this state").title()
    who = (home_carrier or "").title()
    try:
        plain = dict(proxy)
        plain["username"] = rotate_sid(re.sub(r"-isp-[^-]+", "", re.sub(r"-city-[^-]+", "", username)))
        proxy_exit_ip(plain)
        other_ok = True
    except BaseException:
        other_ok = False
    if other_ok:
        return ("NO " + (who.upper() + " " if who else "") + "EXITS · the proxy has no " + (who + " " if who else "") + "mobile IPs to give in " + where
                + " right now (other carriers connect)." + data_note + " Not opened; will retry, and new orders go to other accounts.")
    return "PROXY NOT ANSWERING · the proxy refused every connection, for any carrier." + data_note + " Not opened; will retry."


def run_proxy_diag(profile_name):
    """Read-only look at why a profile's proxy refuses to connect. Changes nothing on the profile.
    Tries the saved proxy login against two sites, asks Multilogin for a brand-new proxy login and tries that too,
    and asks Multilogin how much proxy data the account has. The password is never reported."""
    out = {"diag": True, "profile": profile_name, "box": socket.gethostname()}
    try:
        _folder, pid = mlx_find(profile_name, {"mlx_profile": profile_name})
        meta = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [pid]}, token=mlx_token())
        profs = (meta.get("data") or {}).get("profiles") or []
        proxy = ((profs[0].get("parameters") if profs else {}) or {}).get("proxy") or {}
    except Exception as failure:
        out["error"] = "could not read the profile's proxy: " + str(failure)[:220]
        return out
    out["saved"] = {"host": proxy.get("host"), "port": proxy.get("port"), "type": proxy.get("type"), "username": proxy.get("username")}
    for name, target, path in (("saved_ipify", "api.ipify.org", "/?format=json"), ("saved_amazon", "www.amazon.com", "/robots.txt")):
        try:
            if name == "saved_ipify":
                out[name] = "ok " + str(proxy_exit_ip(proxy))
            else:
                raw = _socks5_https_get(proxy.get("host"), proxy.get("port") or 0, str(proxy.get("username") or ""), str(proxy.get("password") or ""), target, path)
                out[name] = "ok " + raw[:40].replace("\r\n", " ")
        except BaseException as failure:
            out[name] = "failed: " + str(failure)[:160]
    # The same saved login with a fresh session token (what the gate's retries do).
    try:
        rotated = dict(proxy)
        rotated["username"] = rotate_sid(str(proxy.get("username") or ""))
        out["saved_new_session"] = "ok " + str(proxy_exit_ip(rotated))
    except BaseException as failure:
        out["saved_new_session"] = "failed: " + str(failure)[:160]
    # Which part of the saved login's targeting is the one with no exits: the same login with pieces left out.
    try:
        base = str(proxy.get("username") or "")
        def without(u, *keys):
            for k in keys:
                u = re.sub(r"-" + k + r"-[^-]+", "", u)
            return u
        variants = {
            "no_isp": without(base, "isp"),
            "no_isp_no_city": without(base, "isp", "city"),
            "no_isp_no_city_no_region": without(base, "isp", "city", "region"),
            "no_type": without(base, "type"),
            "no_isp_no_type": without(base, "isp", "type"),
            "country_only": without(base, "isp", "city", "region", "type"),
        }
        out["variants"] = {}
        for vname, vuser in variants.items():
            trial = dict(proxy)
            trial["username"] = rotate_sid(vuser)
            try:
                out["variants"][vname] = "ok " + str(proxy_exit_ip(trial))
            except BaseException as failure:
                out["variants"][vname] = "failed: " + str(failure)[:80]
    except BaseException as failure:
        out["variants_error"] = str(failure)[:160]
    # Which carrier names the proxy accepts for a mobile exit in this state (to find the right pin for each carrier).
    try:
        plain = re.sub(r"-isp-[^-]+", "", re.sub(r"-city-[^-]+", "", str(proxy.get("username") or "")))
        out["carrier_names"] = {}
        if "-type-" in plain:
            for cand in ("verizon", "verizon_wireless", "verizon_business", "cellco_partnership", "verizon_g_home", "t_mobile_usa", "at_t", "att", "at_t_mobility"):
                trial = dict(proxy)
                trial["username"] = rotate_sid(plain.replace("-type-", "-isp-" + cand + "-type-", 1))
                try:
                    out["carrier_names"][cand] = "ok " + str(proxy_exit_ip(trial))
                except BaseException as failure:
                    out["carrier_names"][cand] = "failed: " + str(failure)[:60]
    except BaseException as failure:
        out["carrier_names_error"] = str(failure)[:160]
    # A brand-new proxy login straight from Multilogin.
    for body in ({"country": "us", "sessionType": "sticky", "protocol": "socks5"},
                 {"country": "us", "sessionType": "sticky", "protocol": "socks5", "IPTTL": 3600, "count": 1}):
        try:
            reply = mlx_request("POST", "https://profile-proxy.multilogin.com/v1/proxy/connection_url", body, token=mlx_token(), timeout=40)
        except BaseException as failure:
            out["fresh_request"] = "failed: " + str(failure)[:300]
            continue
        data = reply.get("data")
        line = data[0] if isinstance(data, list) and data else data
        if not isinstance(line, str) or line.count(":") < 3:
            out["fresh_request"] = "unexpected answer: " + json.dumps(reply)[:300]
            continue
        host, port, rest = line.split(":", 2)
        user, pwd = rest.rsplit(":", 1)
        out["fresh_request"] = "ok"
        out["fresh"] = {"host": host, "port": port, "username": user,
                        "same_host": host == str(proxy.get("host")), "same_password": pwd == str(proxy.get("password") or "")}
        try:
            out["fresh_ipify"] = "ok " + str(proxy_exit_ip({"host": host, "port": port, "username": user, "password": pwd, "type": "socks5"}))
        except BaseException as failure:
            out["fresh_ipify"] = "failed: " + str(failure)[:160]
        break
    # How much proxy data Multilogin says the account has.
    for path in ("/v1/user", "/v1/user/traffic", "/v1/proxy/traffic"):
        try:
            request = urllib.request.Request("https://profile-proxy.multilogin.com" + path,
                headers={"Accept": "application/json", "Authorization": "Bearer " + mlx_token(), "User-Agent": AGENT})
            with urllib.request.urlopen(request, timeout=30) as response:
                out["data" + path.replace("/", "_")] = response.read().decode(errors="replace")[:400]
        except urllib.error.HTTPError as error:
            out["data" + path.replace("/", "_")] = "http " + str(error.code) + ": " + error.read().decode(errors="replace")[:160]
        except BaseException as failure:
            out["data" + path.replace("/", "_")] = "failed: " + str(failure)[:120]
    return out


def run_ip_probe(profile_name, key):
    """Reads a Multilogin profile's proxy and checks that IP through ipapi.is, WITHOUT opening the browser.
    Proves the IP-quality gate on a real profile before it is wired into warm-up and first launch."""
    if str(profile_name).startswith("diag:"):
        return run_proxy_diag(str(profile_name)[5:])
    out = {"profile": profile_name}
    try:
        _folder, pid = mlx_find(profile_name, {"mlx_profile": profile_name})
    except Exception as failure:
        out["error"] = "profile not found: " + str(failure)[:220]
        return out
    try:
        meta = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [pid]}, token=mlx_token())
    except Exception as failure:
        out["error"] = "could not read the profile's proxy: " + str(failure)[:220]
        return out
    profs = (meta.get("data") or {}).get("profiles") or []
    params = (profs[0].get("parameters") if profs else {}) or {}
    proxy = params.get("proxy") or {}
    out["proxy_type"] = proxy.get("type")
    out["proxy_keys"] = sorted([k for k in proxy.keys() if k != "password"])
    if not proxy.get("host"):
        out["proxy_has_host"] = False
        out["error"] = ("This profile's proxy has no external host/port — Multilogin is keeping the IP inside the "
                        "browser, so it can't be checked before launch. We'd use a generated Mobile proxy string instead.")
        return out
    out["proxy_has_host"] = True
    if not key:
        out["error"] = "no ipapi key reached the box"
        return out
    # The proxy login (not the password) — tells us whether a session token can drive rotation.
    out["proxy_username"] = proxy.get("username")
    try:
        d = ipapi_check(proxy, key)
    except Exception as failure:
        out["error"] = "ipapi.is through the proxy failed: " + str(failure)[:200]
        return out
    out.update(ip_verdict(d))
    # Rotation test: open a fresh connection a few seconds later and see whether the mobile IP moves on
    # its own. If it changes, headless rotation is as simple as reconnecting.
    try:
        time.sleep(3)
        d2 = ipapi_check(proxy, key)
        out["second_ip"] = d2.get("ip")
        out["ip_changed_on_reconnect"] = bool(d2.get("ip") and d2.get("ip") != d.get("ip"))
    except Exception as failure:
        out["second_ip_error"] = str(failure)[:160]
    # Write test: rotate the sid on the profile and confirm the change took AND yields a new IP.
    # This proves end-to-end headless rotation before it's wired into the live gate.
    try:
        new_user = rotate_sid(proxy.get("username") or "")
        out["write_endpoint"] = mlx_set_proxy(pid, (profs[0] if profs else {}).get("name"), params, new_user)
        meta2 = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [pid]}, token=mlx_token())
        p2 = (((meta2.get("data") or {}).get("profiles") or [{}])[0].get("parameters") or {}).get("proxy") or {}
        out["write_took"] = (p2.get("username") == new_user)
        if p2.get("username"):
            try:
                d3 = ipapi_check(p2, key)
                out["rotated_ip"] = d3.get("ip")
                out["rotated_changed"] = bool(d3.get("ip") and d3.get("ip") != d.get("ip"))
            except Exception as failure:
                out["rotated_ip_error"] = str(failure)[:160]
    except Exception as failure:
        out["write_error"] = str(failure)[:220]
    return out


def _ip_key(username):
    return hashlib.sha256(("ipgate:" + (username or "")).encode()).hexdigest()[:40]


def _slug(s):
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def _apply_target(username, target):
    """On first launch, steer the mobile session to a target location by rewriting the username's -region-/-city-."""
    if not target:
        return username
    parts = [p.strip() for p in str(target).split(",")]
    city = _slug(parts[0]) if len(parts) > 1 else ""
    region = _slug(parts[-1])
    u = username
    if region:
        u = re.sub(r"-region-[^-]+", "-region-" + region, u) if "-region-" in u else u + "-region-" + region
    if city:
        u = re.sub(r"-city-[^-]+", "-city-" + city, u) if "-city-" in u else u + "-city-" + city
    return u


def should_ip_gate(reason, before_orders):
    """Which opens the gate guards: warm-up and first sign-in always; orders/checks only if the operator chose to."""
    if reason == "manual browser":
        return False
    if reason.startswith("warm") or reason == "sign-in":
        return True
    return bool(before_orders)


def ip_gate_open(label, secrets, reason):
    """Before a Multilogin profile opens, make sure its mobile IP reads clean on ipapi.is (not proxy/datacenter/
    vpn/tor/abuser). Rotate the session token (sid) up to 10 times to find a clean one, match it to the account's
    home carrier/region, write the winner onto the profile, and only then allow the open. Returns (ok, note)."""
    try:
        ctx = call("/api/worker/v1/ip-gate", {"op": "ctx", "account": label})
    except Exception as failure:
        log("ip gate ctx failed for " + label + ": " + str(failure)[:160])
        return True, ""  # never block an open because the gate's own plumbing hiccuped
    if not ctx.get("on") or not should_ip_gate(reason, ctx.get("before_orders")):
        return True, ""
    if not ipapi_key_box:
        return True, ""
    try:
        _folder, pid = mlx_find(label, secrets)
        meta = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [pid]}, token=mlx_token())
        gate_prof = (((meta.get("data") or {}).get("profiles") or [{}])[0])
        gate_params = gate_prof.get("parameters") or {}
        proxy = gate_params.get("proxy") or {}
    except Exception as failure:
        log("ip gate could not read the proxy for " + label + ": " + str(failure)[:160])
        return True, ""  # can't read it (not a Multilogin-managed proxy?) — don't block the open
    current_user = proxy.get("username") or ""
    if not current_user or not proxy.get("host"):
        return True, ""
    has_home = bool(ctx.get("has_home"))
    home_carrier = (ctx.get("home_carrier") or "").strip().lower()
    home_region = (ctx.get("home_region") or "").strip().lower()
    base_user = current_user
    if not has_home and ctx.get("target_location"):
        base_user = _apply_target(base_user, ctx.get("target_location"))
    # A saved login pinned to a carrier name that has no mobile exits is cleaned up before the first try.
    if "-isp-verizon_g_home" in base_user:
        base_user = base_user.replace("-isp-verizon_g_home", "")
    # Carrier pin: an account with a known home carrier asks the proxy for that carrier by name. Without the pin a
    # state-wide mobile login hands back whichever carrier it likes, and the home-carrier check then fails every try.
    if has_home and not re.search(r"-isp-[^-]+", base_user) and "-type-" in base_user:
        # Only a carrier name known to have mobile exits is pinned. "verizon_g_home" has none (every try is refused), so
        # Verizon accounts are left unpinned and matched by the carrier check below instead.
        pin = "t_mobile_usa" if ("t-mobile" in home_carrier or "tmobile" in home_carrier) else ""
        if pin:
            base_user = base_user.replace("-type-", "-isp-" + pin + "-type-", 1)
            log("ip gate: pinned " + label + "'s proxy login to its home carrier (" + pin + ")")
    # Home city first: an account that was widened to the whole state (because its city had no exits that day) asks
    # for its home city again at the start of every session, so it does not hop between cities. If the city still has
    # no exits, the fallback below widens it again for this session only.
    if has_home and not re.search(r"-city-[^-]+", base_user) and re.search(r"-region-[^-]+", base_user):
        want = str(ctx.get("target_location") or "").split(",")[0].strip().lower()
        city = re.sub(r"[^a-z0-9]+", "_", want).strip("_") or ("los_angeles" if home_region == "california" else "")
        if city:
            base_user = re.sub(r"(-region-[^-]+)", lambda m: m.group(1) + "-city-" + city, base_user, count=1)
            log("ip gate: asking for " + label + "'s home city first (" + city + ")")
    attempt_user = base_user
    d = {}
    # Warm-up is just browsing, so the gate is best-effort there: a couple of quick tries and then open anyway.
    # Orders keep the strict ten-try block — they must not place on a dirty IP.
    is_warm = (reason or "").startswith("warm")
    last_proxy_err = None
    read_any = False
    read_fails = 0
    wrong_seen = set()
    for attempt in range(2 if is_warm else 10):
        test_proxy = dict(proxy)
        test_proxy["username"] = attempt_user
        # First read the exit IP for FREE (ipify — no ipapi.is credit). If this exact IP was already
        # cleared recently, skip the paid quality check entirely. Multilogin can change the IP on its own
        # under the same session, so we key on the IP, not the session token.
        try:
            cur_ip = proxy_exit_ip(test_proxy)
            read_any = True
        except Exception as failure:
            if is_warm:
                break
            # A dead/rotated mobile session often answers a raw CONNECT with a SOCKS failure (reply 1).
            # Instead of giving up on the first bad read, rotate to a fresh session token and try the
            # next IP — the strict loop still caps the number of attempts.
            last_proxy_err = str(failure)[:100]
            # City fallback: when the city's mobile pool has no exits at all (every session is refused), widen the
            # same login to the whole state by leaving the city out, and if that is still refused, leave the carrier
            # pin out too. The carrier + state + clean-IP checks below still have to pass before anything opens.
            read_fails += 1
            if read_fails == 2 and re.search(r"-city-[^-]+", base_user):
                base_user = re.sub(r"-city-[^-]+", "", base_user)
                log("ip gate: no exits for " + label + "'s city; trying the same login state-wide")
            elif read_fails == 4 and re.search(r"-isp-[^-]+", base_user):
                base_user = re.sub(r"-isp-[^-]+", "", base_user)
                log("ip gate: still no exits for " + label + "; trying state-wide without the carrier pin (carrier is still checked)")
            attempt_user = rotate_sid(base_user)
            continue
        cached = None
        if cur_ip:
            try:
                cg = call("/api/worker/v1/ip-gate", {"op": "cache_get", "key": cur_ip})
                if cg.get("fresh"):
                    cached = cg
            except Exception:
                pass
        if cached is not None:
            d = cached.get("result") or {}
            passed = cached.get("pass")
        else:
            try:
                con = call("/api/worker/v1/ip-gate", {"op": "consume"})
            except Exception:
                con = {"ok": True}
            if not con.get("ok"):
                if is_warm:
                    break
                return False, "IP checks reached today's budget (" + str(con.get("budget")) + "). This account is waiting for IP checks until the daily reset."
            try:
                d = ip_verdict(ipapi_check(test_proxy, ipapi_key_box))
            except Exception as failure:
                if is_warm:
                    break
                return False, "IP not checked (ipapi.is error: " + str(failure)[:120] + "). Not opened; will retry."
            passed = d.get("pass")
            if d.get("ip"):
                try:
                    call("/api/worker/v1/ip-gate", {"op": "cache_put", "key": d.get("ip"), "pass": bool(passed), "result": d})
                except Exception:
                    pass
        matches = True
        if has_home:
            cc = (d.get("carrier") or "").strip().lower()
            cr = (d.get("region") or "").strip().lower()
            matches = (not home_carrier or cc == home_carrier) and (not home_region or cr == home_region)
            if passed and not matches:
                # A clean IP on the wrong carrier or state: remembered so the reason can say what the proxy offered.
                wrong_seen.add(((d.get("carrier") or "another carrier") + (" in " + d.get("region") if d.get("region") and cr != home_region else "")).strip())
        if passed and matches:
            d["tried"] = attempt + 1
            if attempt_user != current_user:
                try:
                    mlx_set_proxy(pid, gate_prof.get("name"), gate_params, attempt_user)
                except Exception as failure:
                    log("ip gate could not save the winning proxy for " + label + ": " + str(failure)[:160])
                    if is_warm:
                        return True, ""
                    return False, "Found a clean IP but could not save it to the profile. Not opened."
            try:
                call("/api/worker/v1/ip-gate", {"op": "result", "account": label, "result": d, "outcome": "pass"})
            except Exception:
                pass
            return True, ""
        attempt_user = rotate_sid(base_user)
    if is_warm:
        # No clean IP, but warm-up only browses — open with the current proxy and keep aging the profile.
        return True, ""
    if not read_any and last_proxy_err is not None:
        # Every attempt failed to even read the IP — a transient proxy/session problem, not a dirty IP.
        # Surface it as retryable rather than flagging the account for help.
        try:
            return False, proxy_fail_reason(proxy, base_user, home_carrier, home_region) + " (" + last_proxy_err + ")"
        except Exception:
            return False, "Couldn't read the proxy's IP after 10 tries; will retry. (" + last_proxy_err + ")"
    if has_home and wrong_seen:
        # The proxy answered with clean IPs, just never on this account's carrier. That is the proxy's pool, not a
        # problem with the account, so it is not flagged for help: it waits and tries again.
        return False, ("NO " + home_carrier.upper() + " EXITS · the proxy only offered " + ", ".join(sorted(wrong_seen))[:120] + "; this account needs "
                       + home_carrier.title() + " in " + (home_region or "its state").title() + ". Not opened; will retry, and new orders go to other accounts.")
    try:
        call("/api/worker/v1/ip-gate", {"op": "result", "account": label, "result": {"tried": 10, "pass": False, "last": d}, "outcome": "help"})
    except Exception:
        pass
    return False, "No clean mobile IP after 10 tries. Marked for help; not opened."


def run_account_ip_check(label):
    """A one-off, on-demand proxy check for one account (the console 'Check IP' button). Reads the account's
    Multilogin proxy and checks the IP through ipapi.is — no browser opens, no rotation. For looking before
    you build the Amazon account. Needs no Amazon password."""
    out = {"account": label}
    try:
        secrets = call("/api/worker/v1/accounts/secrets", {"account": label})
    except Exception as failure:
        out["error"] = "could not load the account: " + str(failure)[:160]
        return out
    if (secrets.get("engine") or "multilogin") != "multilogin":
        out["error"] = "not a Multilogin account — nothing to check here"
        return out
    try:
        _folder, pid = mlx_find(label, secrets)
        meta = mlx_request("POST", MLX_API + "/profile/metas", {"ids": [pid]}, token=mlx_token())
        proxy = (((meta.get("data") or {}).get("profiles") or [{}])[0].get("parameters") or {}).get("proxy") or {}
    except Exception as failure:
        out["error"] = "could not read the profile's proxy: " + str(failure)[:180]
        return out
    if not proxy.get("host"):
        out["error"] = "this profile has no external proxy (set a Mobile proxy on it in Multilogin first)"
        return out
    if not ipapi_key_box:
        out["error"] = "no ipapi key on the box"
        return out
    try:
        out.update(ip_verdict(ipapi_check(proxy, ipapi_key_box)))
    except Exception as failure:
        out["error"] = "ipapi.is error through the proxy: " + str(failure)[:160]
    return out


DEVICE_JS = """() => {
  let gl = '';
  try {
    const c = document.createElement('canvas').getContext('webgl');
    const x = c.getExtension('WEBGL_debug_renderer_info');
    gl = c.getParameter(x.UNMASKED_VENDOR_WEBGL) + ' / ' + c.getParameter(x.UNMASKED_RENDERER_WEBGL);
  } catch (e) { gl = 'none'; }
  return {
    webdriver: navigator.webdriver, ua: navigator.userAgent, platform: navigator.platform,
    uaPlatform: navigator.userAgentData ? navigator.userAgentData.platform : '', cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory,
    languages: (navigator.languages || []).join(','), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: screen.width + 'x' + screen.height + ' avail ' + screen.availWidth + 'x' + screen.availHeight + ' window ' + window.outerWidth + 'x' + window.outerHeight + ' dpr ' + devicePixelRatio,
    webgl: gl, plugins: navigator.plugins.length, chrome: typeof window.chrome, touch: navigator.maxTouchPoints,
  };
}"""


def device_report(page, label):
    """What a website can see about this account's browser and connection: where the proxy address is, and
    whether the browser's time zone, language, screen and graphics agree with it. Read from a neutral site, for the log."""
    try:
        page.goto("https://ipinfo.io/json", wait_until="domcontentloaded", timeout=20000)
        where = json.loads(page.inner_text("body"))
    except Exception as failure:
        where = {"error": str(failure)[:80]}
    try:
        seen = page.evaluate(DEVICE_JS)
    except Exception as failure:
        seen = {"error": str(failure)[:80]}
    flags = []
    if where.get("country") and where.get("country") != "US":
        flags.append("the proxy address is located in " + str(where.get("country")) + ", not the US")
    if where.get("timezone") and seen.get("timezone") and where["timezone"] != seen["timezone"]:
        flags.append("browser time zone " + str(seen["timezone"]) + " does not match the address's " + str(where["timezone"]))
    if seen.get("webdriver"):
        flags.append("the browser says it is automated (webdriver)")
    if any(word in str(seen.get("webgl", "")).lower() for word in ("swiftshader", "llvmpipe", "software", "none")):
        flags.append("graphics are a server's software renderer: " + str(seen.get("webgl"))[:70])
    if "Windows" in str(seen.get("ua", "")) and "Win" not in str(seen.get("platform", "")):
        flags.append("says Windows but the platform reads " + str(seen.get("platform")))
    line = ("device check " + label + ": address " + str(where.get("ip", "")) + " " + str(where.get("city", "")) + ", " + str(where.get("region", "")) + ", " + str(where.get("country", ""))
            + " | " + str(where.get("org", "")) + " | tz " + str(where.get("timezone", "")) + " || browser: " + json.dumps(seen)[:700]
            + " || flags: " + ("; ".join(flags) if flags else "none"))
    log(line)
    try:
        call("/api/worker/v1/log", {"type": "device", "text": line[:3500]})
    except Exception:
        pass
    return flags


class Stop(Exception):
    """A clean, explained stop: the message is shown to the operator as is."""


class RobotCheck(Stop):
    """Amazon showed its "are you a person" page."""


def attach_bytes_meter(page, meter):
    """Sums the encoded (over-the-wire) bytes for this session via CDP, for the proxy-data gauge. Also
    counts image/media/font requests that were BLOCKED vs. still LOADED (and the bytes they pulled), so
    we can tell whether the heavy-asset block is actually working instead of guessing. Best-effort; if
    anything about the CDP hookup fails the session still runs, the meter just stays at 0."""
    try:
        cdp = page.context.new_cdp_session(page)
        cdp.send("Network.enable")

        heavy = ("Image", "Media", "Font")
        kinds = {}

        def on_response(evt):
            try:
                kinds[evt.get("requestId")] = evt.get("type")
            except Exception:
                pass

        def on_finished(evt):
            try:
                n = int(evt.get("encodedDataLength") or 0)
                meter["bytes"] += n
                if kinds.pop(evt.get("requestId"), None) in heavy:
                    meter["img_loaded"] = meter.get("img_loaded", 0) + 1
                    meter["img_bytes"] = meter.get("img_bytes", 0) + n
            except Exception:
                pass

        def on_failed(evt):
            try:
                if evt.get("type") in heavy and evt.get("blockedReason"):
                    meter["img_blocked"] = meter.get("img_blocked", 0) + 1
            except Exception:
                pass

        cdp.on("Network.responseReceived", on_response)
        cdp.on("Network.loadingFinished", on_finished)
        cdp.on("Network.loadingFailed", on_failed)
    except Exception:
        pass


def run_in_account_browser(label, note, work, reason="", summary=None):
    """Opens the account's own Kameleo browser on its dedicated proxy, runs `work(page, secrets)`, and always
    takes a screenshot and closes the profile afterwards. Returns (result, error text, screenshot, outgoing ip)."""
    profile_id = ""
    engine = "kameleo"
    result, error, shot, exit_ip = None, "", "", ""
    try:
        current_job["label"] = label  # so a page seen anywhere in this job can be tied to the account
    except Exception:
        pass
    data_meter = {"bytes": 0}
    stage = ["getting ready"]
    opened_at = time.time()
    saved_stderr = capture_stderr()
    try:
        secrets = call("/api/worker/v1/accounts/secrets", {"account": label})
        if not secrets.get("password") and reason != "manual browser" and not reason.startswith("warm"):
            # The browser can be opened by hand before any Amazon sign-in exists, and warm-up can browse as a
            # guest to build cookies on a fresh profile; everything else needs the password.
            raise Stop("No Amazon password is saved for this account.")
        engine = "multilogin" if secrets.get("engine") == "multilogin" else "kameleo"
        if engine == "kameleo" and (not secrets.get("proxy") or not secrets["proxy"].get("host")):
            raise Stop("No dedicated proxy is attached to this account.")

        stage[0] = "installing the remote control"
        with install_guard:
            ensure_playwright()
        from playwright.sync_api import sync_playwright

        box_ip = direct_ip()
        mlx_endpoint = ""
        if engine == "multilogin":
            # IP-quality gate: check (and if needed rotate) the mobile IP before the browser ever opens.
            stage[0] = "checking the IP"
            note("checking the IP")
            gate_ok, gate_note = ip_gate_open(label, secrets, reason)
            if not gate_ok:
                raise Stop(gate_note)
            stage[0] = "opening the Multilogin profile"
            note("opening the Multilogin profile")
            profile_id, mlx_endpoint = mlx_start(label, secrets)
        else:
            stage[0] = "creating the device identity"
            profile_id = ensure_profile(label, secrets)
        note("opening the browser")

        # Tell the watchdog how to force this browser shut if the job hangs: stopping the profile kills the
        # remote browser, so any stuck Playwright call raises and the thread unwinds and frees its slot.
        def _force_close(_pid=profile_id, _engine=engine):
            try:
                if _engine == "multilogin":
                    mlx_stop(_pid)
                else:
                    kameleo("POST", "/profiles/" + _pid + "/stop", {})
            except Exception:
                pass
        register_job_closer(_force_close)

        humanize()
        human_state.on = True
        human_state.pace = random.uniform(1.5, 2.1) if reason.startswith(("place order", "cart-only", "order check")) else 1.0
        stage[0] = "starting the remote control"
        with sync_playwright() as playwright:
            stage[0] = "connecting to the " + ("Multilogin" if engine == "multilogin" else "Kameleo") + " browser"
            endpoint = mlx_endpoint or ("ws://" + KAMELEO.split("://", 1)[1] + "/playwright/" + profile_id)
            # A proxy can refuse one connection (most often when the same account is opened again seconds
            # after its last session closed). Wait and try again before calling it a problem.
            browser = None
            for attempt in range(4):
                try:
                    browser = playwright.chromium.connect_over_cdp(endpoint_url=endpoint, timeout=600000)
                    break
                except Exception as failure:
                    if "proxy_connection_issue" not in str(failure) or attempt == 3:
                        if "proxy_connection_issue" in str(failure):
                            raise Stop("The proxy for " + label + " did not connect after 4 tries. The account itself is fine; it is tried again on the next check.")
                        raise
                    log("proxy for " + label + " did not connect (try " + str(attempt + 1) + " of 4); waiting 20 seconds")
                    time.sleep(20)
            stage[0] = "opening a page"
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.new_page()
            page.set_default_timeout(30000)
            watch(page)
            attach_bytes_meter(page, data_meter)
            try:
                stage[0] = "checking the proxy"
                note("checking the proxy")
                page.goto("https://api.ipify.org/?format=text", wait_until="domcontentloaded", timeout=25000)
                exit_ip = page.inner_text("body").strip()[:45]
                if not exit_ip or (box_ip and exit_ip == box_ip):
                    raise Stop("The proxy is not being used (the browser shows this box's own address). Stopped before opening Amazon.")
                report(label, exit_ip=exit_ip)
                if reason == "sign-in":
                    stage[0] = "checking what the browser looks like"
                    try:
                        device_report(page, label)
                    except Exception:
                        pass
                result = work(page, secrets, stage)
            finally:
                # An order run that is stopping: one AI look at the page, so the error says in plain words what Amazon wants.
                if sys.exc_info()[0] is not None and reason.startswith(("place order", "cart-only")) and not current_job.get("recorded_done"):
                    try:
                        current_job["ai_read"] = assist_read(page, label, stage[0])
                    except Exception:
                        current_job["ai_read"] = ""
                shot = snap(page)
    except Stop as stop:
        error = str(stop)[:1800]
        if current_job.get("ai_read"):
            error = (current_job["ai_read"] + " | " + error)[:1800]
            current_job["ai_read"] = ""
    except BaseException as failure:
        error = "While " + stage[0] + ": " + repr(failure)[:300]
        log("browser session ended unexpectedly while " + stage[0] + ": " + repr(failure)[:300])
    finally:
        low_level = restore_stderr(saved_stderr)
        if error and low_level and not error.startswith(("Amazon", "No ", "The proxy", "This item", "Out of stock")):
            error = error + " | details: " + low_level
        if profile_id and engine == "multilogin":
            mlx_stop(profile_id)
        elif profile_id:
            try:
                kameleo("POST", "/profiles/" + profile_id + "/stop", {})
            except Exception as failure:
                log("could not stop the profile cleanly: " + str(failure)[:200])
        # Block check: did the heavy-asset block actually stop images/media/fonts this session?
        blocked = int(data_meter.get("img_blocked") or 0)
        loaded = int(data_meter.get("img_loaded") or 0)
        img_mb = round((int(data_meter.get("img_bytes") or 0)) / 1e6, 1)
        log("block check: " + str(blocked) + " heavy assets blocked, " + str(loaded)
            + " loaded (" + str(img_mb) + " MB of images/media/fonts still pulled)")
        # One line in the account's access log: when, why, and how it went.
        try:
            fine, outcome = (False, error) if error else (True, "done")
            if summary:
                fine, outcome = summary(result, error)
            call("/api/worker/v1/accounts/access", {"account": label, "reason": reason or "session", "ok": bool(fine),
                 "result": str(outcome or "")[:600], "exit_ip": exit_ip, "seconds": int(time.time() - opened_at),
                 "bytes": int(data_meter.get("bytes") or 0),
                 "img_blocked": blocked, "img_loaded": loaded, "img_bytes": int(data_meter.get("img_bytes") or 0)})
        except Exception as failure:
            log("could not write the access log: " + str(failure)[:200])
    return result, error, shot, exit_ip


def sign_in_job(label):
    try:
        current_job["text"] = "signing in " + label
        report(label, note="getting ready", error="")

        def work(page, secrets, stage):
            stage[0] = "signing in on Amazon"
            return amazon_sign_in(page, label, secrets)

        result, error, shot, _ = run_in_account_browser(
            label, lambda text: report(label, note=text), work, reason="sign-in",
            summary=lambda r, e: (True, "signed in") if r and r[0] == "signed_in" and not e else (False, e or (r[1] if r and r[1] else "sign-in did not finish")))
        state, reason = result if result else ("needs_sign_in", "")
        error = error or reason
        report(label, session_state=state, error=error, note="signed in" if state == "signed_in" else "sign-in did not finish", screenshot=shot, done=True)
        log("sign-in for " + label + " finished: " + state + (" (" + error + ")" if error else ""))
    finally:
        current_job["text"] = ""
        job_lock.release()


# ---------------------------------------------------------------- redeem a gift card onto an account (no order)
#
# DiceDrop's engine loads a library gift card onto an account before an order. This job does only that part:
# sign in, open the Redeem page, enter the claim code, apply it, read the new balance, and report. It never
# touches the cart or checkout, so it is safe to run on its own ("Add card test" in the console).

GC_REDEEM_PAGE = "https://www.amazon.com/gc/redeem"
# One URL that shows the balance + "Amazon Balance Activity" table on BOTH account UI styles.
# 0.94.0 — after an order is placed, take the buyer's address back out of the account's address book, so
# addresses do not pile up on the account. Removing a saved address does not change an order already placed.
# Only the address this order shipped to is touched, and never the account's default address. Any trouble
# here is logged and skipped: it can never change the order.
ADDRESS_BOOK = "https://www.amazon.com/a/addresses"


def remove_saved_address(page, ship):
    name = str((ship or {}).get("name") or "").strip()
    zip5 = str((ship or {}).get("postal_code") or "").strip()[:5]
    if not name or not zip5:
        return "skipped · no name or ZIP on the order"
    page.goto(ADDRESS_BOOK, wait_until="domcontentloaded", timeout=60000)
    pause(1.5, 2.5)
    account_lost_check(page)
    removed = 0
    for _ in range(3):  # the same buyer can be saved more than once after retries
        cards = page.locator("div[id^='ya-myab-display-address-block'], div.address-column, div.normal-desktop-address-tile")
        target = None
        for index in range(min(cards.count(), 60)):
            card = cards.nth(index)
            try:
                if not card.is_visible():
                    continue
                words = " ".join((card.inner_text(timeout=2000) or "").split())
            except Exception:
                continue
            if name.lower() not in words.lower() or zip5 not in words:
                continue
            if "default" in words.lower():
                continue  # never the account's own default address
            target = card
            break
        if target is None:
            break
        link = target.locator("a[id^='ya-myab-address-delete-btn'], a:has-text('Remove'), span:has-text('Remove') >> xpath=ancestor-or-self::a[1]").first
        if link.count() == 0:
            break
        link.click(timeout=6000)
        pause(0.8, 1.6)
        confirmed = False
        for selector in ["[id^='deleteAddressModal'][id$='submit-btn'] input", "[id^='deleteAddressModal'][id$='submit-btn']",
                         ".a-popover:visible input[type='submit']", ".a-popover:visible button:has-text('Yes')", ".a-popover:visible span:has-text('Yes') >> xpath=ancestor::*[self::span or self::button][1]"]:
            try:
                button = page.locator(selector)
                for k in range(min(button.count(), 8)):
                    if button.nth(k).is_visible():
                        button.nth(k).click(timeout=6000)
                        confirmed = True
                        break
            except Exception:
                pass
            if confirmed:
                break
        if not confirmed:
            break
        removed += 1
        settle(page)
        pause(1.0, 2.0)
    return ("removed " + str(removed) + " saved address" + ("es" if removed != 1 else "")) if removed else "not found in the address book"


# 0.95.0 — the sweep: clears buyer addresses already sitting in an account's address book (left by earlier orders
# and by checkouts that failed after the address was added). It runs at the end of a routine order check, at most
# a few removals per visit so it reads like a person tidying up, and once an account's book is clean it is not
# opened again that day. The default address is never removed, and neither is the last address left.
ADDRESS_SWEEP_DIR = os.path.join(os.path.expanduser("~"), ".dd_address_sweep")


def sweep_address_book(page, label, limit=4):
    today = time.strftime("%Y-%m-%d")
    marker = os.path.join(ADDRESS_SWEEP_DIR, re.sub(r"[^A-Za-z0-9_-]", "_", label or "account"))
    try:
        if open(marker).read().strip() == today:
            return "already clean today"
    except Exception:
        pass
    page.goto(ADDRESS_BOOK, wait_until="domcontentloaded", timeout=60000)
    pause(1.5, 2.5)
    account_lost_check(page)
    selector = "div[id^='ya-myab-display-address-block'], div.address-column, div.normal-desktop-address-tile"
    removed = 0
    clean = False
    while removed < limit:
        cards = page.locator(selector)
        shown = []
        for index in range(min(cards.count(), 80)):
            card = cards.nth(index)
            try:
                if card.is_visible():
                    words = " ".join((card.inner_text(timeout=2000) or "").split())
                    if re.search(r"\b\d{5}\b", words):  # a real address tile, not the "Add address" tile
                        shown.append((card, words))
            except Exception:
                continue
        extra = [(card, words) for card, words in shown if "default" not in words.lower()]
        if len(shown) < 2 or not extra or not any("default" in words.lower() for _, words in shown):
            # nothing to clear, or no default to anchor on: leave the book exactly as it is
            clean = len(shown) < 2 or not extra
            break
        target = extra[-1][0]
        link = target.locator("a[id^='ya-myab-address-delete-btn'], a:has-text('Remove')").first
        if link.count() == 0:
            break
        link.click(timeout=6000)
        pause(0.8, 1.6)
        confirmed = False
        for confirm in ["[id^='deleteAddressModal'][id$='submit-btn'] input", "[id^='deleteAddressModal'][id$='submit-btn']",
                        ".a-popover:visible input[type='submit']", ".a-popover:visible button:has-text('Yes')"]:
            try:
                button = page.locator(confirm)
                for k in range(min(button.count(), 8)):
                    if button.nth(k).is_visible():
                        button.nth(k).click(timeout=6000)
                        confirmed = True
                        break
            except Exception:
                pass
            if confirmed:
                break
        if not confirmed:
            break
        removed += 1
        settle(page)
        pause(1.5, 3.0)
    if clean:
        try:
            os.makedirs(ADDRESS_SWEEP_DIR, exist_ok=True)
            with open(marker, "w") as handle:
                handle.write(today)
        except Exception:
            pass
    return ("removed " + str(removed) + " old address" + ("es" if removed != 1 else "") + ("" if clean else " · more next visit")) if removed else ("clean" if clean else "left as is")


GC_BALANCE_PAGE = "https://www.amazon.com/gp/css/gc/balance?ref_=ya_d_c_gc"


def read_gc_balance(page):
    """Reads the current Amazon gift-card balance off the balance / redeem / wallet page, or None."""
    try:
        txt = page.inner_text("body")
    except Exception:
        return None
    for pattern in (r"Your Amazon Balance:\s*\$([0-9,]+\.[0-9]{2})", r"Gift Card Balance:\s*\$([0-9,]+\.[0-9]{2})", r"\$([0-9,]+\.[0-9]{2})\s*available"):
        found = re.search(pattern, txt)
        if found:
            try:
                return float(found.group(1).replace(",", ""))
            except Exception:
                pass
    return None


def read_gc_activity(page):
    """Reads the 'Amazon Balance Activity' table into a list of {date, description, amount}. Newest first.
    Amount is signed (a debit like -$10.68 is negative). Best-effort — returns [] on any trouble."""
    try:
        rows = page.evaluate(
            """() => {
              const out = [];
              for (const t of document.querySelectorAll('table')) {
                const head = (t.innerText || '').toLowerCase();
                if (!head.includes('closing balance') && !head.includes('description')) continue;
                for (const tr of t.querySelectorAll('tr')) {
                  const tds = tr.querySelectorAll('td');
                  if (tds.length < 3) continue;
                  out.push(Array.from(tds).map((td) => (td.innerText || '').replace(/\\s+/g, ' ').trim()));
                }
              }
              return out.slice(0, 40);
            }"""
        )
    except Exception:
        return []
    acts = []
    for cells in rows or []:
        if len(cells) < 3:
            continue
        amt_cell = cells[2]
        m = re.search(r"\$([0-9,]+\.[0-9]{2})", amt_cell)
        if not m:
            continue
        try:
            val = float(m.group(1).replace(",", ""))
        except Exception:
            continue
        if "-" in amt_cell.split("$")[0]:
            val = -val
        acts.append({"date": cells[0][:40], "description": cells[1][:200], "amount": val})
    return acts


def redeem_gift_card_job(job):
    label = job.get("account_label") or ""
    code = (job.get("code") or "").strip()
    job_id = job.get("id") or ""

    def say(**fields):
        try:
            call("/api/worker/v1/cards/redeemed", dict(fields, job=job_id))
        except Exception as failure:
            log("could not report the redeem for " + label + ": " + str(failure)[:160])

    try:
        current_job["text"] = "adding a gift card to " + label
        say(phase="start")
        report(label, note="adding a gift card", error="")

        def work(page, secrets, stage):
            stage[0] = "signing in on Amazon"
            st = amazon_sign_in(page, label, secrets)
            if not st or st[0] != "signed_in":
                raise Stop("Could not sign in to add the gift card" + ((": " + st[1]) if st and len(st) > 1 and st[1] else "."))
            stage[0] = "opening the redeem page"
            page.goto(GC_REDEEM_PAGE, wait_until="domcontentloaded", timeout=90000)
            pause(1.5, 3.0)
            before = read_gc_balance(page)
            stage[0] = "entering the claim code"
            if not (fill_field(page, "#gc-redemption-input", code)
                    or fill_field(page, "input[name='claimCode']", code)
                    or fill_field(page, "input[autocomplete='off'][type='text']", code)):
                raise Stop("Could not find the claim-code box on the redeem page.")
            pause(0.6, 1.4)
            stage[0] = "applying the gift card"
            if not safe_click(page, [
                "#gc-redemption-apply input", "#gc-redemption-apply", "#gc-redemption-apply-button",
                "input[name='Apply to your balance']", "input[type='submit'][aria-labelledby*='redemption']",
                "input[type='submit'][value*='Apply' i]", "[aria-label*='Apply to your balance' i]",
                "form[action*='redeem' i] input[type='submit']", "form[action*='gc' i] input[type='submit']",
                "span.a-button-inner input[type='submit']", "input.a-button-input[type='submit']",
                "text=Apply to your balance", "text=Apply to Your Balance",
            ]):
                raise Stop("Could not find the Apply button on the redeem page.")
            pause(2.5, 4.5)
            try:
                page.wait_for_load_state("domcontentloaded", timeout=20000)
            except Exception:
                pass
            words = page_words(page, 320).lower()
            # Amazon's own answer sits in an alert box further down the page; the first few hundred characters of
            # the page are only the menu. Read the alert itself so "added", "already applied" and "not valid" are seen.
            said = redeem_message(page)
            words = words + " " + said.lower()
            after = read_gc_balance(page)
            # Proof for the card issuer: a picture of Amazon's answer, taken right here on the redeem page (Amazon's
            # header with the account name is cropped off). Only kept when the card does not go on.
            proof = [""]

            def keep_proof():
                if not proof[0]:
                    try:
                        proof[0] = delivery_view_shot(page) or picture(page, card_only=False) or ""
                    except Exception:
                        proof[0] = ""
                return proof[0]
            if ("was added to your" in words or "has been added" in words or "added to your account" in words
                    or (after is not None and before is not None and after > before)):
                return {"ok": True, "balance": after, "message": "added"}
            if "already" in words and ("applied" in words or "redeemed" in words):
                return {"ok": False, "error": "This claim code has already been applied." + ((" Amazon said: " + said[:200]) if said else ""), "said": said, "proof": keep_proof(), "rejected": True}
            if any(bad in words for bad in ("not a valid", "isn't valid", "is not valid", "is invalid", "code is invalid", "cannot be applied", "can't be applied", "unable to")):
                return {"ok": False, "error": "Amazon rejected the claim code: " + (said[:200] if said else page_words(page, 160)), "said": said, "proof": keep_proof(), "rejected": True}
            keep_proof()  # before leaving the redeem page for the balance page
            # The redeem page was ambiguous (Amazon sometimes bounces to a plain page after Apply). Confirm the
            # truth on the balance/activity page: a higher balance, or a "Gift Card added" row with this code.
            try:
                stage[0] = "confirming on the balance page"
                page.goto(GC_BALANCE_PAGE, wait_until="domcontentloaded", timeout=60000)
                pause(1.5, 2.5)
                after2 = read_gc_balance(page)
                acts = read_gc_activity(page)
                tail = re.sub(r"[^A-Za-z0-9]", "", code)[-4:].upper()
                added = any(
                    "added" in (x.get("description", "").lower())
                    and tail and tail in re.sub(r"[^A-Za-z0-9]", "", x.get("description", "")).upper()
                    for x in (acts or [])
                )
                if added or (after2 is not None and before is not None and after2 > before):
                    return {"ok": True, "balance": after2, "message": "added (confirmed on balance page)"}
            except Stop:
                raise
            except Exception:
                pass
            return {"ok": False, "error": "Redeem result unclear: " + (("Amazon said: " + said) if said else page_words(page, 1400)[330:])[:600], "said": said, "proof": proof[0]}

        result, error, shot, _ = run_in_account_browser(
            label, lambda text: report(label, note=text), work, reason="redeem",
            summary=lambda r, e: (bool(r and r.get("ok")), (r.get("message") if (r and r.get("ok")) else (e or (r.get("error") if r else "redeem failed")))))

        if result and result.get("ok"):
            say(ok=True, balance=("" if result.get("balance") is None else result.get("balance")), message=result.get("message") or "added")
            report(label, note="gift card added", error="", screenshot=shot)
            log("redeem for " + label + " ok (balance " + str(result.get("balance")) + ")")
        else:
            msg = error or (result.get("error") if result else "") or "redeem failed"
            say(ok=False, error=msg, screenshot=(shot or ""),
                amazon_said=((result or {}).get("said") or ""), reject_shot=((result or {}).get("proof") or ""),
                rejected=bool((result or {}).get("rejected")))
            report(label, note="gift card not added", error=str(msg)[:300], screenshot=shot)
            log("redeem for " + label + " failed: " + str(msg)[:160])
    except Exception as failure:
        say(ok=False, error=str(failure)[:300])
        log("redeem job error for " + label + ": " + str(failure)[:200])
    finally:
        current_job["text"] = ""
        # This job took a slot when it started and never gave it back: every gift-card load used up one of the
        # box's job slots for good, until the box stopped taking work and could no longer update itself.
        job_lock.release()


# Read-only balance check: sign in, open the wallet/redeem page, read the live gift-card balance, and report it.
# Never touches the cart or a card — just reads, so DiceDrop can reconcile its records (e.g. after a Prime charge).
def balance_check_job(job):
    label = job.get("account_label") or ""

    def work(page, secrets, stage):
        stage[0] = "signing in on Amazon"
        st = amazon_sign_in(page, label, secrets)
        if not st or st[0] != "signed_in":
            raise Stop("Could not sign in to read the balance" + ((": " + st[1]) if st and len(st) > 1 and st[1] else "."))
        stage[0] = "reading the gift-card balance"
        page.goto(GC_BALANCE_PAGE, wait_until="domcontentloaded", timeout=90000)
        pause(1.5, 3.0)
        bal = read_gc_balance(page)
        if bal is None:
            # A balance page that will not read is how a locked account first shows itself here: look for
            # Amazon's "Account on hold" screen before calling it a plain failed read.
            pause(2.0, 3.0)
            account_lost_check(page)
        acts = read_gc_activity(page)
        return {"ok": bal is not None, "balance": bal, "activity": acts}

    try:
        current_job["text"] = "reading the balance on " + label
        report(label, note="reading the balance", error="")
        result, error, shot, _ = run_in_account_browser(
            label, lambda text: report(label, note=text), work, reason="balance",
            summary=lambda r, e: (bool(r and r.get("ok")), ("balance " + str(r.get("balance")) if (r and r.get("ok")) else (e or "balance read failed"))))
        if result and result.get("balance") is not None:
            try:
                call("/api/worker/v1/accounts/balance", {"account_label": label, "balance": result.get("balance"), "activity": result.get("activity") or []})
            except Exception as failure:
                log("could not report the balance for " + label + ": " + str(failure)[:160])
            report(label, note="balance read", error="")
            log("balance for " + label + " = " + str(result.get("balance")))
        else:
            msg = error or "could not read the balance"
            report(label, note="balance read failed", error=str(msg)[:300])
            log("balance read for " + label + " failed: " + str(msg)[:160])
    except Exception as failure:
        log("balance job error for " + label + ": " + str(failure)[:200])
    finally:
        current_job["text"] = ""
        job_lock.release()


# ---------------------------------------------------------------- cart-only run (never places an order)
#
# A cart-only run clears the cart, adds the item, opens checkout, adds the buyer's address there
# (Change -> Add a new delivery address -> Use this address), adds the gift note, reads the totals, takes a
# screenshot, and stops. A "place_order" run does the same and then buys, through place_order() and nothing else.
# Every general-purpose click helper refuses buy buttons.

CART_PAGE = "https://www.amazon.com/gp/cart/view.html"
NEVER_CLICK = ("place your order", "place order", "buy now", "placeyourorder", "turbo-checkout")

STATES = {
    "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas", "CA": "California", "CO": "Colorado", "CT": "Connecticut",
    "DE": "Delaware", "DC": "District of Columbia", "FL": "Florida", "GA": "Georgia", "HI": "Hawaii", "ID": "Idaho", "IL": "Illinois",
    "IN": "Indiana", "IA": "Iowa", "KS": "Kansas", "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine", "MD": "Maryland",
    "MA": "Massachusetts", "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi", "MO": "Missouri", "MT": "Montana", "NE": "Nebraska",
    "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey", "NM": "New Mexico", "NY": "New York", "NC": "North Carolina",
    "ND": "North Dakota", "OH": "Ohio", "OK": "Oklahoma", "OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island",
    "SC": "South Carolina", "SD": "South Dakota", "TN": "Tennessee", "TX": "Texas", "UT": "Utah", "VT": "Vermont", "VA": "Virginia",
    "WA": "Washington", "WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming",
}


def safe_click(page, selectors):
    """Clicks the first visible match, but refuses anything that looks like a buy button."""
    for selector in selectors:
        target = first_visible(page, selector)
        if target is None:
            continue
        try:
            described = " ".join([
                target.inner_text(timeout=2000) or "",
                target.get_attribute("value") or "",
                target.get_attribute("name") or "",
                target.get_attribute("aria-label") or "",
                target.get_attribute("id") or "",
            ]).lower()
        except Exception:
            described = ""
        if any(word in described for word in NEVER_CLICK):
            raise Stop("Refused to click a buy button (" + selector + "). This run never places orders.")
        # A short timeout so a match that is present but not actionable (e.g. a button behind a dialog) can never
        # hang for Playwright's 30-second default; move on to the next selector instead.
        try:
            target.click(timeout=6000)
            return True
        except Exception:
            continue
    return False


def click_text(page, texts):
    """Clicks a button or link by the words a person reads on it. Never a buy button."""
    for text in texts:
        if any(word in text.lower() for word in NEVER_CLICK):
            raise Stop("Refused to click \"" + text + "\". This run never places orders.")
        try:
            matches = page.get_by_text(text, exact=True)
            for index in range(min(matches.count(), 5)):
                candidate = matches.nth(index)
                if not candidate.is_visible():
                    continue
                # Amazon's yellow buttons are a caption with an invisible input laid over it. Click the real control.
                target = candidate
                try:
                    shell = candidate.locator("xpath=ancestor-or-self::*[self::a or self::button or @role='button' or contains(concat(' ', normalize-space(@class), ' '), ' a-button ')][1]")
                    if shell.count() > 0:
                        inner = shell.locator("input, button").first
                        target = inner if inner.count() > 0 else shell.first
                except Exception:
                    target = candidate
                try:
                    target.click(timeout=6000)
                except Exception:
                    target.click(timeout=6000, force=True)
                return True
        except Exception:
            continue
    return False


_ticking = threading.local()


def account_lost_page(page):
    """True on Amazon's "Account on hold temporarily ... verify your identity with a photo of your government-issued
    ID" page. Amazon shows it in place of every page once it has locked the account."""
    try:
        low = page_words(page, 3000).lower()
    except Exception:
        return False
    return ("account on hold temporarily" in low
            or ("recover your account" in low and "government-issued id" in low)
            or ("verify your identity" in low and "government-issued id" in low and "on hold" in low))


def account_lost_check(page):
    """Reports a lost account to DiceDrop (which archives it, closes its un-shipped orders as Cancelled by Amazon
    and writes off its balance) and stops the job. Does nothing on any other page."""
    try:
        if not account_lost_page(page):
            return
    except Exception:
        return
    label = ""
    try:
        label = current_job.get("label") or ""
    except Exception:
        label = ""
    order_no = ""
    shot = ""
    try:
        found = re.search(r"\b(\d{3}-\d{7}-\d{7})\b", page_words(page, 2500))
        order_no = found.group(1) if found else ""
    except Exception:
        pass
    try:
        shot = picture(page, card_only=False) or ""
    except Exception:
        shot = ""
    log("ACCOUNT LOST: Amazon put " + (label or "this account") + " on hold and asks for a government ID" + ((" · order " + order_no) if order_no else ""))
    if label:
        report(label, session_state="locked", account_lost=True, lost_order=order_no, done=True, note="account lost",
               error="ACCOUNT LOST · Amazon put the account on hold and asks for a government-issued ID" + ((" · order " + order_no) if order_no else ""),
               screenshot=shot)
    raise Stop("Amazon has put this account on hold and asks for a government-issued ID. The account is lost.")


def settle(page):
    try:
        page.wait_for_load_state("domcontentloaded", timeout=45000)
    except Exception:
        pass
    pause(1.5, 3.0)
    # Amazon's "Check the box to continue · I am human" page is ticked wherever it shows up, on any page,
    # in any kind of job. (The guard stops this from calling itself while it is ticking.)
    if getattr(_ticking, "on", False):
        return
    # Amazon's "Account on hold temporarily · verify your identity with a government-issued ID" page means the
    # account is gone. Say so once, with a picture and the order number the page names, and end the job.
    account_lost_check(page)
    _ticking.on = True
    try:
        if human_check(page) and pass_human_checkbox(page):
            log("ticked Amazon's \"I am human\" box and carried on")
            try:
                p = current_job.get("progress")
                if p:
                    p(note="ticked Amazon's \"I am human\" box")
            except Exception:
                pass
    except Exception:
        pass
    finally:
        _ticking.on = False


def pick_saved_account(page, secrets):
    """Amazon's "Switch accounts" page lists the accounts this browser knows. Picks this account's own entry
    (the one showing its sign-in email), which leads on to the password step. True when it clicked."""
    try:
        words = page_words(page, 600).lower()
        email = (secrets.get("login_email") or "").strip().lower()
        if "switch accounts" not in words or not email or email not in words:
            return False
        for selector in [".cvf-account-switcher-claim", ".cvf-account-switcher-profile-details", "[data-test-id='accountType']"]:
            rows = page.locator(selector)
            for index in range(min(rows.count(), 6)):
                row = rows.nth(index)
                if row.is_visible() and email in row.inner_text(timeout=2000).lower():
                    row.click(timeout=8000)
                    return True
        entry = page.get_by_text(email, exact=False).first
        if entry.is_visible():
            entry.click(timeout=8000)
            return True
    except Stop:
        raise
    except Exception as failure:
        log("could not pick the account on Amazon's Switch accounts page: " + str(failure).split("\n")[0][:160])
    return False


def pass_sign_in_wall(page, label, secrets):
    """Amazon sometimes asks for the password again before the cart, address book, or checkout."""
    for _ in range(4):
        if visible(page, CAPTCHA):
            raise Stop("Amazon is showing a picture puzzle. Solve it once through the box's screen viewer.")
        if "/ap/" not in page.url:
            return
        if visible(page, OTP):
            code = call("/api/worker/v1/totp", {"account": label})
            human_type(page, OTP, code["code"])
            click_first(page, ["#auth-signin-button", "input[type='submit']"])
        elif visible(page, PASSWORD):
            human_type(page, PASSWORD, secrets["password"])
            click_first(page, ["#signInSubmit", "input[type='submit']"])
        elif visible(page, EMAIL):
            human_type(page, EMAIL, secrets["login_email"])
            click_first(page, ["input#continue", "#continue input", "#continue", "input[type='submit']"])
        elif pick_saved_account(page, secrets):
            pass
        else:
            raise Stop("Amazon wants extra verification before continuing.")
        settle(page)
    if "/ap/" in page.url:
        raise Stop("Amazon kept asking to sign in again.")


def clear_cart(page, label, secrets):
    page.goto(CART_PAGE, wait_until="domcontentloaded", timeout=90000)
    settle(page)
    clear_human_checkbox(page, CART_PAGE)
    pass_sign_in_wall(page, label, secrets)
    for _ in range(20):
        if not safe_click(page, ["input[data-action='delete']", "span[data-action='delete'] input", "input[value='Delete']", "input[name^='submit.delete']"]):
            break
        pause(1.5, 2.5)


REGULAR_PRICE_JS = r"""
() => {
  const vis = (n) => n && n.offsetParent !== null;
  // Find the most specific visible element whose text is the "Regular Price" option label.
  let cands = Array.from(document.querySelectorAll('span,div,label,a,li')).filter(n => {
    const t = (n.textContent || '').trim();
    return /regular price/i.test(t) && t.length < 80 && vis(n);
  });
  if (!cands.length) return 'none';
  cands.sort((a, b) => a.textContent.length - b.textContent.length);
  const label = cands[0];
  let el = label;
  for (let i = 0; i < 8 && el; i++) {
    const r = el.querySelector && el.querySelector('input[type=radio]');
    if (r) { r.scrollIntoView({block:'center'}); r.click(); return 'radio'; }
    if (el.matches && el.matches('[role=radio],[role=button],.a-accordion-row,.a-button-input,a')) {
      el.scrollIntoView({block:'center'}); el.click(); return 'row';
    }
    el = el.parentElement;
  }
  label.scrollIntoView({block:'center'}); label.click();
  return 'text';
}
"""


def select_regular_price(page):
    """Some items show a Prime-exclusive deal price selected by default, alongside a 'Regular Price'
    option. A non-Prime account can't use the Prime price — Amazon hides Add to Cart and shows
    'Join Prime' instead — so pick Regular Price to buy at the normal price through the usual flow.
    Returns how it was picked ('radio'/'row'/'text'), or '' when there was nothing to pick."""
    outcome = ""
    for _ in range(3):
        try:
            outcome = page.evaluate(REGULAR_PRICE_JS)
        except Exception:
            outcome = "none"
        if outcome in ("radio", "row", "text"):
            settle(page)
            if visible(page, "#add-to-cart-button"):
                return outcome
        if outcome == "none":
            return ""
        pause()
    return outcome


def decline_prime(page):
    """Dismiss Amazon's 'join Prime' upsell (the checkout interstitial at /checkout/p/.../pip, or a
    product-page offer) by choosing No thanks, so a non-Prime order keeps going. Returns True when it
    declined one, False when there was no Prime offer to dismiss."""
    try:
        here = bool(page.query_selector("#prime-signup-button-announce, #prime-declineCTA, [id*='prime-signup'], [id*='prime-interstitial'], [id*='primeAcquisition']"))
    except Exception:
        here = False
    if not here:
        try:
            here = page.locator("text=/join Prime/i").count() > 0
        except Exception:
            here = False
    if not here:
        return False
    if safe_click(page, ["#prime-declineCTA", "a#prime-declineCTA", "input[name='prime-interstitial-decline']", "#prime-no-thanks", "a#no-thanks"]):
        settle(page)
        return True
    if click_text(page, ["No thanks", "No Thanks", "No, thanks", "Not now", "Continue without Prime"]):
        settle(page)
        return True
    return False


SHIP_FREE_JS = r"""
() => {
  const money = (s) => { const m = (s || '').match(/\$\s?(\d+\.\d{2})/); return m ? parseFloat(m[1]) : null; };
  const radios = Array.from(document.querySelectorAll('input[type=radio]')).filter(r => r.offsetParent !== null);
  const opts = [];
  for (const r of radios) {
    let row = r;
    for (let i = 0; i < 5 && row.parentElement; i++) row = row.parentElement;
    const txt = ((row && row.textContent) || '').replace(/\s+/g, ' ').trim();
    const hasDate = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*/i.test(txt);
    const free = /\bFREE\b/i.test(txt) || /\$0\.00/.test(txt);
    const cost = free ? 0 : money(txt);
    if (!hasDate || cost === null) continue;   // not a dated delivery option with a readable cost
    opts.push({ r, cost });
  }
  if (!opts.length) return 'none';
  const current = opts.find(o => o.r.checked);
  const curCost = current ? current.cost : Infinity;
  opts.sort((a, b) => a.cost - b.cost);
  const best = opts[0];
  // Only ever switch a PAID selection down to a free one — never reshuffle between equal-cost options.
  if (best.cost === 0 && curCost > 0) {
    best.r.scrollIntoView({ block: 'center' });
    best.r.click();
    return 'picked-free';
  }
  return 'no-change';
}
"""


def select_free_shipping(page):
    """At checkout, switch a paid delivery option down to the free one. A $35+ order ships free on the
    slower speed, but checkout can default to a paid faster speed (notably on non-Prime accounts), so
    this avoids the shipping fee. Only ever downgrades a paid selection to free. Returns 'picked-free'
    when it switched, else ''."""
    for _ in range(2):
        try:
            outcome = page.evaluate(SHIP_FREE_JS)
        except Exception:
            outcome = "none"
        if outcome == "picked-free":
            settle(page)
            return "picked-free"
        if outcome == "none":
            pause()  # the delivery options may not be rendered yet; give it a moment and retry once
            continue
        return ""
    return ""


# Signals that an add-to-cart actually took: Amazon's confirmation panel / sidesheet.
ATC_CONFIRM = "#sw-atc-confirmation, #NATC_SMART_WAGON_CONF_MSG_SUCCESS, #huc-v2-order-row-confirm-text, #attachDisplayAddBaseAlert, #attach-added-to-cart-message"


def cart_count(page):
    """How many items the header cart badge shows. The cart is cleared before adding, so any count
    above zero means the item landed. Returns an int (0 when the badge can't be read)."""
    try:
        return int(page.evaluate(
            "() => { const e = document.querySelector('#nav-cart-count'); "
            "const n = e ? parseInt((e.textContent || '').replace(/[^0-9]/g, ''), 10) : 0; "
            "return isNaN(n) ? 0 : n; }"
        ))
    except Exception:
        return 0


def clear_human_checkbox(page, back_to=""):
    """Amazon's "Check the box to continue · I am human" page can sit in front of any page. Tick it, press
    Continue, and go back to the page we wanted. If the tick does not clear it, say so plainly (never as
    "out of stock")."""
    if not human_check(page):
        return False
    for _ in range(2):
        if pass_human_checkbox(page):
            log("ticked Amazon's \"I am human\" box and carried on")
            try:
                p = current_job.get("progress")
                if p:
                    p(note="ticked Amazon's \"I am human\" box")
            except Exception:
                pass
            if back_to:
                page.goto(back_to, wait_until="domcontentloaded", timeout=90000)
                settle(page)
            if not human_check(page):
                return True
        else:
            pause()
    raise Stop("Amazon shows its \"I am human\" box and ticking it did not clear it. Open the account's live browser, tick it, then press fixed · continue on the order.")


def add_to_cart(page, order):
    page.goto("https://www.amazon.com/dp/" + order["asin"] + "?th=1&psc=1", wait_until="domcontentloaded", timeout=90000)
    settle(page)
    clear_human_checkbox(page, "https://www.amazon.com/dp/" + order["asin"] + "?th=1&psc=1")
    if visible(page, CAPTCHA):
        raise Stop("Amazon is showing a picture puzzle on the product page.")
    look_around(page)  # read the product page before adding it
    # A Prime-exclusive deal price can be selected by default, which hides Add to Cart behind a
    # "Join Prime" wall. On a non-Prime account (or whenever Add to Cart is missing but a regular
    # price is offered), switch to the Regular Price so the order goes through at the normal price.
    if order.get("non_prime") or not visible(page, "#add-to-cart-button"):
        picked = select_regular_price(page)
        if picked:
            log("non-Prime: picked Regular Price (" + str(picked) + ")")
            try:
                p = current_job.get("progress")
                if p:
                    p(note="picked Regular Price (non-Prime)")
            except Exception:
                pass
    if not visible(page, "#add-to-cart-button"):
        availability = ""
        try:
            availability = " ".join(page.locator("#availability").first.inner_text(timeout=3000).split())[:120]
        except Exception:
            pass
        raise Stop("Out of stock or not sold directly: no Add to Cart button on this item." + (" Amazon says: " + availability if availability else ""))
    quantity = int(order.get("quantity") or 1)
    if quantity > 1 and visible(page, "select#quantity"):
        try:
            page.locator("select#quantity").first.select_option(str(quantity))
            pause()
        except Exception:
            pass
    safe_click(page, ["#add-to-cart-button"])
    settle(page)
    # Decline the protection-plan offer if it appears.
    safe_click(page, ["#attachSiNoCoverage input", "#attachSiNoCoverage", "input[aria-labelledby='attachSiNoCoverage-announce']", "#siNoCoverage-announce"])
    pause()
    # Make sure the item actually landed in the cart. The cart was just cleared, so the header count
    # should now read 1+. A dropped add-to-cart request (a flaky connection) can leave it at zero,
    # which otherwise only surfaces later as an empty checkout. Retry the add a couple of times
    # before giving up. We never auto-pick a size/colour here — guessing a variation could ship the
    # wrong item — so a listing that truly needs an option chosen is stopped for a person instead.
    if cart_count(page) > 0 or visible(page, ATC_CONFIRM):
        return
    for attempt in range(2):
        log("add-to-cart did not register (try %d); retrying" % (attempt + 1))
        try:
            p = current_job.get("progress")
            if p:
                p(note="item didn't add — retrying")
        except Exception:
            pass
        page.goto("https://www.amazon.com/dp/" + order["asin"] + "?th=1&psc=1", wait_until="domcontentloaded", timeout=90000)
        settle(page)
        clear_human_checkbox(page, "https://www.amazon.com/dp/" + order["asin"] + "?th=1&psc=1")
        if visible(page, CAPTCHA):
            raise Stop("Amazon is showing a picture puzzle on the product page.")
        if order.get("non_prime") or not visible(page, "#add-to-cart-button"):
            select_regular_price(page)
        if not visible(page, "#add-to-cart-button"):
            break
        safe_click(page, ["#add-to-cart-button"])
        settle(page)
        safe_click(page, ["#attachSiNoCoverage input", "#attachSiNoCoverage", "input[aria-labelledby='attachSiNoCoverage-announce']", "#siNoCoverage-announce"])
        pause()
        if cart_count(page) > 0 or visible(page, ATC_CONFIRM):
            return
    raise Stop(
        "The item would not add to the cart after several tries — it may be a listing that needs a "
        "size or colour chosen (a variation), or the add-to-cart didn't go through. Left for a person "
        "to place by hand. Item: " + (order.get("title") or order.get("asin") or "")
    )


def fill_field(page, selector, value):
    if value and visible(page, selector):
        human_type(page, selector, value)
        return True
    return False


def fill_by(page, selectors, label_text, value, required=True):
    """Fills a form field found by its id, or failing that by the label a person reads next to it."""
    if not value:
        return True
    target = None
    for selector in selectors:
        target = first_visible(page, selector)
        if target is not None:
            break
    if target is None:
        try:
            candidate = page.get_by_label(label_text, exact=False).first
            if candidate.is_visible():
                target = candidate
        except Exception:
            target = None
    if target is None:
        if required:
            raise Stop("Could not find the \"" + label_text + "\" field on Amazon's address form." + describe(page))
        return False
    target.click()
    pause(0.2, 0.5)
    target.fill("")
    target.press_sequentially(value, delay=random.randint(60, 130))
    pause(0.4, 0.9)
    return True


def delivery_change_link(page):
    """The "Change" link that belongs to the delivery address, never the one next to the payment method.
    Found by position: it is the "Change" sitting level with the "Delivering to ..." heading."""
    for selector in ["#addressChangeLinkId", "a[data-testid='Address_selectChangeAddress']"]:
        target = first_visible(page, selector)
        if target is not None:
            return target
    try:
        heading = None
        for words in ["Delivering to", "Shipping to", "Deliver to"]:
            matches = page.get_by_text(words, exact=False)
            for index in range(min(matches.count(), 6)):
                if matches.nth(index).is_visible():
                    heading = matches.nth(index)
                    break
            if heading is not None:
                break
        if heading is None:
            return None
        anchor = heading.bounding_box()
        if not anchor:
            return None
        best, best_gap = None, 9999
        links = page.get_by_text("Change", exact=True)
        for index in range(min(links.count(), 12)):
            link = links.nth(index)
            if not link.is_visible():
                continue
            box = link.bounding_box()
            if not box:
                continue
            gap = abs((box["y"] + box["height"] / 2) - (anchor["y"] + anchor["height"] / 2))
            if gap < best_gap:
                best, best_gap = link, gap
        if best is not None and best_gap <= 120:
            return best
    except Exception:
        pass
    return None


def payment_change_link(page):
    """The "Change" link next to the payment method ("Paying with ..."), never the delivery one.
    Found by position: the "Change" sitting level with the "Paying with" / "Payment method" heading."""
    for selector in ["#payment-change-link", "a[data-testid='payment-selectChange']", "#paymentChangeLinkId", "#change-payment-button"]:
        target = first_visible(page, selector)
        if target is not None:
            return target
    try:
        heading = None
        for words in ["Paying with", "Payment method", "Pay with"]:
            matches = page.get_by_text(words, exact=False)
            for index in range(min(matches.count(), 6)):
                if matches.nth(index).is_visible():
                    heading = matches.nth(index)
                    break
            if heading is not None:
                break
        if heading is None:
            return None
        anchor = heading.bounding_box()
        if not anchor:
            return None
        best, best_gap = None, 9999
        links = page.get_by_text("Change", exact=True)
        for index in range(min(links.count(), 12)):
            link = links.nth(index)
            if not link.is_visible():
                continue
            box = link.bounding_box()
            if not box:
                continue
            gap = abs((box["y"] + box["height"] / 2) - (anchor["y"] + anchor["height"] / 2))
            if gap < best_gap:
                best, best_gap = link, gap
        if best is not None and best_gap <= 120:
            return best
    except Exception:
        pass
    return None


def wait_for_checkout(page, seconds=30):
    """The checkout page fills in its delivery section a moment after it opens. Wait for it."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        if (delivery_change_link(page) is not None or visible(page, "#add-new-address-popover-link")
                or visible(page, "#address-ui-widgets-enterAddressFullName")):
            return True
        try:
            if page.get_by_text("Add a new delivery address", exact=False).first.is_visible():
                return True
        except Exception:
            pass
        time.sleep(1)
    return False


# Pulls the two addresses out of Amazon's "Verify your address" dialog by their visible labels, so it does not
# depend on Amazon's internal field names (those change): the block that starts "Original address" / "Suggested address".
ADDR_SUGGEST_JS = r"""
() => {
  const clean = (t) => (t || '').trim().replace(/^(original address|suggested address)\s*:?\s*/i, '').replace(/edit this address/ig, '').trim();
  const pick = (lab) => {
    let best = '';
    for (const n of document.querySelectorAll('label,li,div,span,p,fieldset')) {
      const t = (n.innerText || '').trim();
      if (t.toLowerCase().startsWith(lab) && t.length < 220 && (!best || t.length < best.length)) best = clean(t);
    }
    return best;
  };
  return { original: pick('original address'), suggested: pick('suggested address') };
}
"""


def verify_address_dialog(page):
    """Returns the visible "Verify your address" dialog (the innermost box that holds its heading, the two
    radios and its own "Use this address" button), or None. Everything is done inside this box so a button
    sitting behind the dialog is never the one clicked."""
    try:
        loc = page.locator(
            "xpath=//*[.//*[contains(normalize-space(.),'Verify your address')]]"
            "[.//input[@type='radio']]"
            "[.//*[contains(normalize-space(.),'Use this address')]]"
        )
        if loc.count() and loc.last.is_visible():
            return loc.last
    except Exception:
        pass
    return None


def resolve_address_suggestion(page, label=""):
    """Handles Amazon's "Verify your address" dialog. The AI decides the buyer's original vs Amazon's suggestion;
    a suggestion is accepted only when the ZIP and street number both match. The radio is chosen by position
    (first = original, second = suggested) and "Use this address" is pressed inside the dialog. Returns True
    when it acted on the dialog, False when there was no such dialog."""
    modal = verify_address_dialog(page)
    if modal is None:
        return False
    try:
        pair = page.evaluate(ADDR_SUGGEST_JS) or {}
    except Exception:
        pair = {}
    original_txt = (pair.get("original") or "").strip()
    suggested_txt = (pair.get("suggested") or "").strip()
    pick = "original"
    if original_txt and suggested_txt:
        answer = {}
        try:
            answer = call("/api/worker/v1/address-choice", {"account": label, "original": original_txt, "suggested": suggested_txt}, timeout=30) or {}
        except Exception:
            answer = {}
        want = answer.get("choice")
        if want == "stop":
            raise Stop("Amazon suggested a different address and it needs a person. " + (answer.get("reason") or "")
                       + " Original: " + original_txt + " | Suggested: " + suggested_txt)
        if want == "suggested" and same_zip_and_number(original_txt, suggested_txt):
            pick = "suggested"
    # Original is pre-selected; only move the radio when we want the suggestion. By position, then by label.
    if pick == "suggested":
        radios = modal.locator("input[type='radio']")
        picked = False
        try:
            if radios.count() >= 2:
                radios.nth(1).check(force=True, timeout=4000)
                picked = True
        except Exception:
            picked = False
        if not picked:
            try:
                modal.get_by_text("Suggested", exact=False).first.click(timeout=3000)
            except Exception:
                pass
    # Press "Use this address" inside the dialog.
    for finder in (
        lambda: modal.get_by_role("button", name="Use this address", exact=False),
        lambda: modal.get_by_text("Use this address", exact=False),
        lambda: modal.locator("input[type='submit'], button[type='submit']"),
    ):
        try:
            btn = finder()
            if btn.count() and btn.last.is_visible():
                btn.last.click(timeout=8000)
                settle(page)
                return True
        except Exception:
            pass
    return False


def _zip_of(text):
    import re
    # The ZIP sits near the end, so take the last 5-digit group (a 5-digit street number earlier won't fool it).
    found = re.findall(r"\b(\d{5})(?:-\d{4})?\b", text or "")
    return found[-1] if found else ""


def _street_number_of(text):
    import re
    found = re.search(r"\b(\d{1,6})\b", (text or "").replace(",", " "))
    return found.group(1) if found else ""


def same_zip_and_number(original, suggested):
    """True only when both addresses carry the same 5-digit ZIP and the same leading street number. This is the
    hard floor under the AI: a suggestion that moves the ZIP or the house number is never accepted automatically."""
    oz, sz = _zip_of(original), _zip_of(suggested)
    on, sn = _street_number_of(original), _street_number_of(suggested)
    return bool(oz) and oz == sz and bool(on) and on == sn


def add_address_at_checkout(page, ship):
    """On the checkout page: Change (delivery) -> Add a new delivery address -> fill the form -> Use this address."""
    prefix = "#address-ui-widgets-enterAddress"
    add_new = ["#add-new-address-popover-link", "#add-new-address-desktop-sasp-tango-link", "a:has-text('Add a new delivery address')", "a:has-text('Add a new address')"]
    form_open = lambda: visible(page, prefix + "FullName") or visible(page, prefix + "Line1")

    def delivering_to_buyer():
        try:
            for words in ["Delivering to " + ship["name"], "Shipping to " + ship["name"]]:
                if page.get_by_text(words, exact=False).first.is_visible():
                    return True
        except Exception:
            pass
        return False

    def ai_open_address_form():
        """Business accounts (and Amazon's newer single-page checkout) label and place the delivery
        "Change" / "Add a new delivery address" controls differently, so the fixed selectors can miss
        them. When that happens, hand the page to the AI helper: it can see the small "Change" link
        next to the address, open the list, and choose "Add a new address" the same way a person would.
        The deterministic filler then takes over once the form (Full name field) is on screen."""
        if form_open() or delivering_to_buyer():
            return True
        try:
            assist(
                page, current_job.get("label") or "",
                "Open Amazon's \"Add a new delivery address\" form so a new shipping address can be typed in. "
                "The current delivery address has a small \"Change\" link or button next to it: click that, "
                "then choose \"Add a new delivery address\" (or \"Add a new address\"). Stop as soon as the "
                "address form with a \"Full name\" field is on screen. Do not place the order and do not reuse "
                "the address already shown.",
                finished=lambda: form_open() or delivering_to_buyer(),
                max_steps=6,
            )
        except Stop:
            raise
        except Exception:
            pass
        return form_open() or delivering_to_buyer()

    if delivering_to_buyer():
        return "already set"

    if not form_open():
        if not any(visible(page, selector) for selector in add_new):
            link = delivery_change_link(page)
            if link is not None:
                link.click()
                settle(page)
        # If this buyer's address is already saved on the account, pick it instead of adding it a second time.
        try:
            saved = page.get_by_text(ship["name"], exact=True)
            for index in range(min(saved.count(), 6)):
                entry = saved.nth(index)
                if not entry.is_visible():
                    continue
                row = entry.locator("xpath=ancestor::*[contains(., '" + ship["postal_code"][:5] + "')][1]")
                if row.count() == 0:
                    continue
                entry.click()
                pause(0.6, 1.2)
                # Picking a saved address can also pop the "Verify your address" dialog; handle it either way.
                resolve_address_suggestion(page, current_job.get("label") or "")
                if delivering_to_buyer() or click_text(page, ["Deliver to this address", "Use this address", "Ship to this address"]) or safe_click(page, ["#shipToThisAddressButton input", "input[data-testid='Address_selectShipToThisAddress']"]):
                    settle(page)
                    for _ in range(20):
                        if delivering_to_buyer():
                            return "picked the saved address"
                        resolve_address_suggestion(page, current_job.get("label") or "")
                        time.sleep(0.5)
                break
        except Exception:
            pass
        if not form_open() and not safe_click(page, add_new):
            # Fixed selectors missed the "Change" / "Add a new address" controls (common on business
            # accounts). Let the AI helper open the form before giving up.
            ai_open_address_form()
            if delivering_to_buyer():
                return "the AI helper set the address"
            if not form_open():
                raise Stop("Could not find \"Add a new delivery address\" on Amazon's checkout page." + describe(page))
        for _ in range(20):
            if form_open():
                break
            time.sleep(0.5)
    pause(1.0, 2.0)

    def choose_state():
        state = (ship.get("state") or "").upper()
        for selector in ["select#address-ui-widgets-enterAddressStateOrRegion-dropdown-nativeId", "select[name='address-ui-widgets-enterAddressStateOrRegion']"]:
            try:
                if page.locator(selector).count() > 0:
                    page.locator(selector).first.select_option(state, force=True)
                    return True
            except Exception:
                continue
        try:
            page.get_by_label("State", exact=True).first.select_option(state)
            return True
        except Exception:
            pass
        if visible(page, "#address-ui-widgets-enterAddressStateOrRegion"):
            first_visible(page, "#address-ui-widgets-enterAddressStateOrRegion").click()
            pause()
            option = page.locator("a.a-dropdown-link", has_text=STATES.get(state, state)).first
            if option.is_visible():
                option.click()
                return True
        return False

    def step_away():
        """Close Amazon's address suggestions by clicking the form's own title. Escape would close the whole form."""
        for words in ["Enter a new shipping address", "Add an address", "Full name (First and Last name)"]:
            try:
                title = page.get_by_text(words, exact=False).first
                if title.is_visible():
                    title.click()
                    pause(0.4, 0.8)
                    return
            except Exception:
                continue

    fill_by(page, [prefix + "FullName"], "Full name", ship["name"])
    fill_by(page, [prefix + "PhoneNumber"], "Phone number", ship.get("phone") or "5125550100", required=False)
    # The street goes in first; Amazon then offers suggestions. Click away from them, then set the rest by hand
    # so the city, state, and ZIP are exactly what the buyer gave.
    fill_by(page, [prefix + "Line1"], "Street address", ship["line1"])
    step_away()
    if not form_open():
        raise Stop("Amazon's address form closed while it was being filled in." + describe(page))
    fill_by(page, [prefix + "Line2"], "Unit or suite number", ship.get("line2") or "", required=False)
    step_away()
    fill_by(page, [prefix + "City"], "City", ship["city"])
    if not choose_state():
        raise Stop("Could not choose the state on Amazon's address form." + describe(page))
    pause(0.4, 0.8)
    fill_by(page, [prefix + "PostalCode"], "ZIP Code", ship["postal_code"])
    step_away()
    # Make sure a suggestion did not overwrite the street.
    try:
        street = first_visible(page, prefix + "Line1")
        if street is not None and street.input_value(timeout=2000).strip().lower() != ship["line1"].strip().lower():
            fill_by(page, [prefix + "Line1"], "Street address", ship["line1"])
            step_away()
    except Exception:
        pass
    pause()

    if not safe_click(page, ["#address-ui-widgets-form-submit-button input", "#address-ui-widgets-form-submit-button", "input[aria-labelledby='address-ui-widgets-form-submit-button-announce']", "span:has-text('Use this address') input", "input[type='submit'][aria-labelledby*='submit-button']"]):
        raise Stop("Could not find \"Use this address\" on Amazon's address form." + describe(page))
    settle(page)
    # Amazon may show a "Verify your address" dialog. It is NOT the address form, so form_open() cannot see it:
    # look for the dialog itself and handle it, retrying briefly in case it appears a moment after submit.
    for _ in range(16):
        if resolve_address_suggestion(page, current_job.get("label") or ""):
            break
        if not form_open() and verify_address_dialog(page) is None:
            break
        time.sleep(0.5)
    for _ in range(30):
        if not form_open() and verify_address_dialog(page) is None:
            break
        time.sleep(0.5)
    if form_open() or verify_address_dialog(page) is not None:
        message = ""
        try:
            message = " ".join(first_visible(page, ".a-alert-error, .a-box.a-alert-inline-error, .a-alert-inline-error").inner_text(timeout=3000).split())[:200]
        except Exception:
            pass
        raise Stop("Address not found: Amazon did not accept the buyer's address." + (" Amazon says: " + message if message else describe(page)))
    settle(page)
    # Some layouts return to the address list with the new one selected and a confirm button. Skip it when delivery
    # is already set, and drop the broad "Deliver to this address" text selector (it matches the page's main
    # checkout continue button, which can sit behind a dialog and hang the step).
    if not delivering_to_buyer():
        safe_click(page, ["#shipToThisAddressButton input", "input[data-testid='Address_selectShipToThisAddress']", "input[aria-labelledby='shipToThisAddressButton-announce']"])
    settle(page)
    first_name = ship["name"].split()[0]
    try:
        body = page.locator("body").first.inner_text(timeout=6000)
    except Exception:
        body = ""
    if first_name.lower() not in body.lower():
        raise Stop("The address was sent, but the checkout page does not show the buyer's name yet." + describe(page))


def add_gift(page, gift):
    """Marks the order as a gift: "Add gift options" -> message and sender -> save. Works only inside the popup.
    Returns a short note. If Amazon does not offer gift options for the item, the run simply carries on."""
    if not gift or not gift.get("enabled") or not (gift.get("message") or "").strip():
        return "gift off"
    if not click_text(page, ["Add gift options", "Change gift options", "Add a gift receipt for easy returns"]):
        return "gift not offered"
    message_box = None
    for attempt in range(24):
        message_box = first_visible(page, "textarea[id*='message' i], textarea[name*='message' i], textarea")
        if message_box is not None:
            break
        if attempt == 8:
            # Some layouts want "this is a gift" ticked before the message box appears.
            try:
                tick = page.get_by_label("gift", exact=False).first
                if tick.is_visible():
                    tick.check()
            except Exception:
                pass
        time.sleep(0.5)
    if message_box is None:
        raise Stop("The gift options opened, but there is no message box." + describe(page))
    pause(0.6, 1.2)

    sender = None
    for selector in ["input[id*='sender' i]", "input[name*='sender' i]", "input[id*='gift' i][id*='from' i]", "input[name*='from' i]", "input[aria-label*='From' i]", "input[placeholder*='From' i]"]:
        sender = first_visible(page, selector)
        if sender is not None:
            break
    if sender is None:
        try:
            candidate = page.get_by_label("From", exact=False).first
            if candidate.is_visible():
                sender = candidate
        except Exception:
            sender = None

    text = gift["message"].strip()
    who = (gift.get("from") or "").strip()
    if sender is None and who:
        text = text + " From " + who
    message_box.click()
    pause(0.2, 0.5)
    message_box.fill("")
    message_box.press_sequentially(text, delay=random.randint(40, 90))
    pause(0.4, 0.8)
    if sender is not None and who:
        sender.click()
        pause(0.2, 0.4)
        sender.fill("")
        sender.press_sequentially(who, delay=random.randint(50, 110))
        pause(0.4, 0.8)

    saved = click_text(page, ["Save gift options", "Save gift options and continue", "Save and continue", "Save"]) or safe_click(page, [
        "input[aria-labelledby*='gift' i][type='submit']", "span[id*='gift' i][id*='save' i] input", "input[name*='gift' i][type='submit']"])
    if not saved:
        raise Stop("Could not find the save button in the gift options." + describe(page))
    for _ in range(30):
        try:
            if not message_box.is_visible():
                break
        except Exception:
            break
        time.sleep(0.5)
    else:
        raise Stop("The gift options did not close after saving." + describe(page))
    settle(page)
    return "gift added" + ("" if sender is not None or not who else " (sender written into the message)")


FRAME_FIELDS_JS = """() => {
  const shown = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
  const key = (e) => [e.id, e.name, e.getAttribute('autocomplete'), e.getAttribute('placeholder'), e.getAttribute('aria-label'),
    (e.labels && e.labels[0] ? e.labels[0].innerText : '')].filter(Boolean).join(' | ').slice(0, 120);
  return {
    fields: [...document.querySelectorAll('input:not([type=hidden]),select')].filter(shown).slice(0, 14).map((e, i) => ({ i, tag: e.tagName.toLowerCase(), type: e.type || '', key: key(e) })),
    buttons: [...document.querySelectorAll('button,input[type=submit],[role=button],a.a-button-text')].filter(shown).slice(0, 10).map((e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().slice(0, 30)),
    says: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 260),
  };
}"""

CARD_KEYS = {
    "number": ["cardnumber", "card-number", "card number", "cc-number", "ccnumber", "creditcardnumber", "card_number"],
    "cvv": ["cvv", "cvc", "csc", "security code", "securitycode", "security-code", "card verification"],
    "exp": ["expir", "exp-date", "expdate", "mm/yy", "mm / yy", "cc-exp"],
    "month": ["expmonth", "exp-month", "exp_month", "cc-exp-month", "month"],
    "year": ["expyear", "exp-year", "exp_year", "cc-exp-year", "year"],
    "name": ["name on card", "cardholder", "cc-name", "accountholdername", "card holder"],
    "zip": ["zip", "postal"],
}


# ---------------------------------------------------------------- AI helper
# When the worker meets a page it has no steps for, it shows the page to DiceDrop's AI helper and gets back one
# action at a time: click this, type that saved detail here, wait, done, or stop with the reason.
# The AI never receives a password or a card detail: it names which saved detail to type and the worker types it.
# It can never press a buy button, cancel, or remove anything: those clicks are refused here, in code.

AI_NEVER = NEVER_CLICK + ("cancel order", "cancel items", "cancel this", "request cancellation", "close your account", "close account",
                          "sign out", "delete", "remove", "buy again", "buy it again", "reorder", "add to cart", "change address")

ASSIST_HOSTS = ("amazon.com",)

ASSIST_JS = """(start) => {
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).visibility !== 'hidden'; };
  const skip = '#navbar, #nav-belt, #nav-main, #navFooter, #rhf, footer, header';
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim().slice(0, 90);
  document.querySelectorAll('[data-dd-ai]').forEach((e) => e.removeAttribute('data-dd-ai'));
  // Anything that holds card details is shown as dots, so no picture of the page can carry them.
  for (const e of document.querySelectorAll('input')) {
    const about = ((e.getAttribute('autocomplete') || '') + ' ' + e.name + ' ' + e.id + ' ' + (e.getAttribute('placeholder') || '')).toLowerCase();
    if ((e.value || '').replace(/\\D/g, '').length >= 3 && /cc-|card|cvv|cvc|security|ending in|expir/.test(about)) e.style.webkitTextSecurity = 'disc';
    if ((e.value || '').replace(/\\D/g, '').length >= 12) e.style.webkitTextSecurity = 'disc';
  }
  const out = [];
  let n = start;
  const all = document.querySelectorAll('button, input:not([type=hidden]), select, textarea, a[href], [role=button], [role=radio], [role=link], [role=checkbox], label');
  for (const e of all) {
    if (out.length >= 70) break;
    if (e.closest(skip)) continue;
    const tag = e.tagName.toLowerCase();
    const type = (e.getAttribute('type') || '').toLowerCase();
    const choice = type === 'radio' || type === 'checkbox';
    if (!shown(e) && !choice) continue;
    const field = tag === 'select' || tag === 'textarea' || (tag === 'input' && !['submit', 'button', 'radio', 'checkbox', 'image'].includes(type));
    let words = '';
    let kind = '';
    if (field) {
      words = clean([e.getAttribute('placeholder'), e.getAttribute('aria-label'), e.labels && e.labels[0] ? e.labels[0].innerText : '', e.name, e.id].filter(Boolean).join(' | '));
      kind = tag === 'select' ? 'dropdown' : 'field';
    } else if (choice) {
      const row = (e.labels && e.labels[0]) || e.closest('label, li, tr, [class*=row], [class*=option], div');
      if (row && !shown(row) && !shown(e)) continue;
      words = clean(row ? row.innerText : '');
      kind = type + (e.checked ? ' (selected)' : '');
    } else if (tag === 'label') {
      if (!e.getAttribute('for') && !e.querySelector('input')) continue;
      continue;  // its radio / checkbox / field is listed itself
    } else {
      const by = e.getAttribute('aria-labelledby');
      words = clean(e.innerText || e.value || e.getAttribute('aria-label') || e.getAttribute('title') || (by && document.getElementById(by) ? document.getElementById(by).innerText : ''));
      if (!words) continue;
      kind = tag === 'a' || e.getAttribute('role') === 'link' ? 'link' : 'button';
    }
    e.setAttribute('data-dd-ai', String(n));
    out.push({ n, kind, words, field, tag, about: clean((e.id || '') + ' ' + (e.name || '')).toLowerCase() });
    n += 1;
  }
  return out;
}"""


def assist_elements(page):
    """Numbers what can be clicked or typed into, across the page and its frames. Never reads a field's value."""
    items, owners = [], {}
    for frame in page.frames:
        try:
            found = frame.evaluate(ASSIST_JS, len(items) + 1)
        except Exception:
            continue
        for item in found:
            owners[item["n"]] = frame
            items.append(item)
        if len(items) >= 120:
            break
    return items, owners


def assist_secrets(label):
    """The saved details the worker may type when the AI names them. They stay on this box and go to Amazon only."""
    import re

    try:
        card = call("/api/worker/v1/accounts/card", {"account": label})
    except Exception:
        return {}
    if not card.get("saved"):
        return {}
    month, year = str(card.get("exp_month") or ""), str(card.get("exp_year") or "")
    values = {
        "card_number": re.sub(r"\D", "", str(card.get("number") or "")),
        "card_security_code": str(card.get("cvv") or ""),
        "card_expiry_mm_yy": (month.zfill(2) + "/" + year[-2:]) if month and year else "",
        "card_exp_month": month,
        "card_exp_year": year,
        "name_on_card": str(card.get("name") or ""),
        "billing_zip": str(card.get("zip") or ""),
    }
    return {name: value for name, value in values.items() if value}


def assist_ask(page, label, goal, step, max_steps, history, names):
    items, owners = assist_elements(page)
    try:
        shot = base64.b64encode(page.screenshot(type="jpeg", quality=50, full_page=False)).decode()
    except Exception:
        shot = ""
    try:
        title = page.title()[:200]
    except Exception:
        title = ""
    answer = call("/api/worker/v1/assist", {
        "account": label, "goal": goal, "step": step, "max_steps": max_steps, "history": history[-12:],
        "url": page.url.split("?")[0][:300], "title": title, "text": page_words(page, 5000),
        "elements": [{"n": i["n"], "kind": i["kind"], "words": i["words"]} for i in items],
        "secrets": sorted(names), "screenshot": shot,
    }, timeout=90)
    return answer, items, owners


def assist(page, label, goal, finished=None, max_steps=10):
    """Lets the AI helper work a page the worker has no steps for. Returns (outcome, reason):
    "done" (goal reached), "stop" (the AI or a safety rule says a person is needed; reason says why),
    or "off" (the helper could not be asked)."""
    history, values, waits, refused = [], None, 0, 0
    current_job["ai_steps"] = 0
    for step in range(1, max_steps + 1):
        try:
            if finished and finished():
                return "done", "the page moved on"
            host = page.url.split("/")[2].lower() if "://" in page.url else ""
            if not any(host == allowed or host.endswith("." + allowed) for allowed in ASSIST_HOSTS):
                return "stop", "the page left Amazon (" + host[:40] + ")"
            if values is None:
                values = assist_secrets(label)
            answer, items, owners = assist_ask(page, label, goal, step, max_steps, history, values.keys())
        except Stop:
            raise
        except Exception as failure:
            log("AI helper could not be asked: " + str(failure)[:160])
            return "off", "the AI helper could not be reached"
        if answer.get("unavailable"):
            log("AI helper is not available: " + str(answer.get("reason"))[:120] + " " + str(answer.get("detail") or "")[:120])
            return "off", str(answer.get("reason") or "the AI helper is not available")
        current_job["ai_steps"] = step
        action, why = answer.get("action"), " ".join(str(answer.get("reason") or "").split())[:240]
        item = next((i for i in items if i["n"] == answer.get("element")), None)
        log("AI step " + str(step) + ": " + str(action) + (' "' + item["words"][:50] + '"' if item and action in ("click", "type_secret") else "")
            + (" [" + str(answer.get("secret")) + "]" if action == "type_secret" else "") + " - " + why + " (page: " + str(answer.get("page_is") or "")[:90] + ")")
        if action == "done":
            if finished and not finished():
                history.append("you said done, but the worker's own check shows the goal is not reached yet")
                continue
            return "done", why
        if action == "stop":
            return "stop", why or "the AI helper stopped without a reason"
        if action == "wait":
            waits += 1
            if waits > 3:
                return "stop", "the page did not change"
            time.sleep(4)
            history.append("waited 4 seconds")
            continue
        if item is None:
            history.append("element " + str(answer.get("element")) + " is not on the page; pick a number from the list")
            continue
        target = owners[item["n"]].locator('[data-dd-ai="' + str(item["n"]) + '"]').first
        described = (item["words"] + " " + item.get("about", "")).lower()
        try:
            if action == "click":
                if any(word in described for word in AI_NEVER):
                    refused += 1
                    log("AI helper: refused to click \"" + item["words"][:50] + "\"")
                    if refused >= 2:
                        return "stop", "the only way forward was a button the worker never presses (" + item["words"][:40] + ")"
                    history.append('REFUSED: the worker never clicks "' + item["words"][:50] + '". Choose something else or stop.')
                    continue
                try:
                    if item["kind"].startswith(("radio", "checkbox")):
                        target.check(timeout=6000, force=True)
                    else:
                        target.click(timeout=8000)
                except Exception:
                    target.click(timeout=6000, force=True)
                history.append('clicked ' + item["kind"] + ' "' + item["words"][:60] + '"')
                try:
                    page.wait_for_load_state("domcontentloaded", timeout=20000)
                except Exception:
                    pass
                pause(2.0, 3.5)
            elif action == "type_secret":
                name = answer.get("secret")
                if name not in values:
                    history.append("that saved detail does not exist; the ones that do: " + (", ".join(sorted(values)) or "none"))
                    continue
                if not item.get("field"):
                    history.append('"' + item["words"][:50] + '" is not something that can be typed into')
                    continue
                if item.get("tag") == "select":
                    value = values[name]
                    for option in [value, value.lstrip("0"), value[-2:]]:
                        try:
                            target.select_option(option, timeout=3000)
                            break
                        except Exception:
                            continue
                else:
                    target.click(timeout=6000)
                    pause(0.2, 0.5)
                    target.fill("")
                    target.press_sequentially(values[name], delay=random.randint(60, 110))
                    try:
                        target.evaluate("e => { e.style.webkitTextSecurity = 'disc'; }")
                    except Exception:
                        pass
                history.append("typed the saved " + name + ' into "' + item["words"][:50] + '"')
                pause(0.5, 1.0)
        except Stop:
            raise
        except Exception as failure:
            history.append("that did not work: " + str(failure).split("\n")[0][:120])
    return "stop", "not finished after " + str(max_steps) + " steps"


def assist_read(page, label, doing):
    """One look, no actions: the AI says in a plain sentence what the page is asking for. For error reports."""
    try:
        answer, _, _ = assist_ask(page, label, "READ ONLY. Do not click or type anything. The worker stopped while " + str(doing)[:80]
                                  + ". Answer with the action stop, and as the reason one short plain sentence saying what this page is asking for or why the order cannot continue.", 1, 1, [], [])
        if answer.get("unavailable"):
            return ""
        return " ".join(str(answer.get("reason") or "").split())[:240]
    except Exception:
        return ""


GOAL_VERIFY_CHECKOUT = ("Amazon stopped the checkout on a payment verification page right after the order was submitted. Get past it so the payment is confirmed: "
                        "for example choose the card on file, type the card number or security code again where Amazon asks, and press the button that verifies or continues. "
                        "The goal is reached when Amazon shows the order confirmation (thank you) page. If Amazon wants identity confirmed in a way the worker cannot do, stop.")
GOAL_VERIFY_ORDER = ("This placed order shows a notice that the bank requires verification of the card. Answer it: press Verify payment, choose the card on file, "
                     "type its card number again where asked, press Verify card, and accept any step that keeps the same payment method. "
                     "The goal is reached when Amazon confirms the card was verified or returns to the order. Never place a new order.")


def verify_payment(page, label):
    """Amazon's "Verify payment" page asks to confirm the card. Look through the page and its frames for the
    fields it shows, fill the ones this account has saved card details for, and submit once.
    Returns a short note of what happened. Card details are never written to the log or sent anywhere but Amazon."""
    seen = []
    target, layout = None, None
    # Amazon often passes through this address for a second on its way to the confirmation page.
    for _ in range(4):
        time.sleep(1)
        if "/cpe/" not in page.url.lower():
            return ""
    for _ in range(30):
        if "/cpe/" not in page.url.lower():
            return ""
        for frame in page.frames:
            try:
                found = frame.evaluate(FRAME_FIELDS_JS)
            except Exception:
                continue
            if found.get("fields"):
                target, layout = frame, found
                break
        if target is not None:
            break
        time.sleep(1)
    try:
        for frame in page.frames:
            try:
                found = frame.evaluate(FRAME_FIELDS_JS)
                seen.append({"frame": frame.url.split("?")[0][-60:], "fields": [f["tag"] + ":" + f["type"] + " " + f["key"] for f in found.get("fields", [])], "buttons": found.get("buttons", []), "says": found.get("says", "")[:200]})
            except Exception:
                continue
    except Exception:
        pass
    current_job["verify_seen"] = json.dumps(seen)[:1800]
    if target is None:
        # Keep a picture of exactly what the bank / Amazon is asking for, so a person can see it.
        try:
            current_job["verify_shot"] = base64.b64encode(page.screenshot(type="jpeg", quality=55, full_page=False)).decode()
        except Exception:
            current_job["verify_shot"] = ""
        log("verify payment at checkout: nothing to fill in. frames: " + ", ".join(sorted({f.url.split("?")[0][-70:] for f in page.frames}))[:600])
        helped = verify_with_ai(page, label)
        if helped:
            return helped
        return "Amazon asked to verify the payment, but showed no fields to fill in (it may want an approval from the bank or card app)"

    card = call("/api/worker/v1/accounts/card", {"account": label})
    if not card.get("saved"):
        return "Amazon asked to verify the card, and this account has no card details saved"

    month, year = str(card.get("exp_month", "")), str(card.get("exp_year", ""))
    values = {"number": card.get("number", ""), "cvv": card.get("cvv", ""), "exp": month + "/" + year[-2:], "month": month, "year": year,
              "name": card.get("name") or "", "zip": card.get("zip") or ""}
    filled, last = [], None
    inputs = target.locator("input:not([type=hidden]), select")
    for field in layout["fields"]:
        described = field["key"].lower()
        kind = ""
        for name in ["number", "cvv", "month", "year", "exp", "name", "zip"]:
            if any(word in described for word in CARD_KEYS[name]):
                kind = name
                break
        if not kind or not values.get(kind) or kind in filled:
            continue
        try:
            visible_inputs = [inputs.nth(i) for i in range(min(inputs.count(), 40)) if inputs.nth(i).is_visible()]
            element = visible_inputs[field["i"]]
            if field["tag"] == "select":
                choice = values[kind]
                for option in [choice, choice.lstrip("0"), choice[-2:]]:
                    try:
                        element.select_option(option)
                        break
                    except Exception:
                        continue
            else:
                element.click()
                pause(0.2, 0.5)
                element.fill("")
                element.press_sequentially(values[kind], delay=random.randint(60, 120))
                last = element
            filled.append(kind)
            pause(0.4, 0.9)
        except Exception:
            continue
    if not filled:
        helped = verify_with_ai(page, label)
        if helped:
            return helped
        return "Amazon asked to verify the payment with fields the worker does not recognize yet"
    pause(0.6, 1.2)
    sent = False
    for words in ["Verify", "Continue", "Submit", "Confirm", "Verify card", "Save", "Done"]:
        try:
            button = target.get_by_role("button", name=words, exact=True).first
            if button.is_visible():
                button.click()
                sent = True
                break
        except Exception:
            continue
    if not sent and last is not None:
        try:
            last.press("Enter")
            sent = True
        except Exception:
            pass
    return "payment verified with the saved card (" + ", ".join(filled) + ")" + ("" if sent else ", but no button to send it was found")


def verify_with_ai(page, label):
    """The checkout verification page has nothing the worker's own steps recognize: let the AI helper work it.
    Returns the note for the order, or "" when the helper could not be asked."""
    outcome, why = assist(page, label, GOAL_VERIFY_CHECKOUT, finished=lambda: "/cpe/" not in page.url.lower())
    if outcome == "off":
        return ""
    if outcome == "done":
        current_job["verify_ai_ok"] = True
        if why == "the page moved on" and not current_job.get("ai_steps"):
            # Amazon's own payment check finished before anything had to be done: say exactly that.
            log("verify payment at checkout: Amazon's payment check passed on its own")
            return "Amazon ran a payment check at checkout and it passed on its own"
        log("verify payment at checkout: answered with the AI helper")
        return "payment verification answered at checkout (AI helper)"
    current_job["verify_reason"] = why
    try:
        current_job["verify_shot"] = base64.b64encode(page.screenshot(type="jpeg", quality=55, full_page=False)).decode()
    except Exception:
        pass
    return "Amazon asked to verify the payment: " + why


ORDER_NUMBER = r"\b\d{3}-\d{7}-\d{7}\b"


def order_numbers(view):
    import re

    try:
        return set(re.findall(ORDER_NUMBER, view.url + " " + view.content()))
    except Exception:
        return set()


def confirm_payment_method(page):
    """Amazon can insert a "Use this payment method" page (/checkout/p/.../pay) before the final review,
    with the account's card already selected. Confirm the selected card to advance to Place your order.
    This only clicks the continue button — it never changes which card is selected. Returns True if it
    advanced, False when this page is not showing."""
    try:
        url = (page.url or "").lower()
    except Exception:
        url = ""
    on_pay = url.rstrip("/").endswith("/pay") or "/pay?" in url
    if not on_pay:
        try:
            on_pay = bool(page.query_selector("#checkout-primary-continue-button")) and page.get_by_text("Use this payment method", exact=False).count() > 0
        except Exception:
            on_pay = False
    if not on_pay:
        return False
    if safe_click(page, ["#checkout-primary-continue-button", "#checkout-primary-continue-button-announce", "#orderSummaryPrimaryActionBtn"]):
        settle(page)
        return True
    if click_text(page, ["Use this payment method"]):
        settle(page)
        return True
    return False


def ensure_gift_card_selected(page, label=""):
    """Make the account's Amazon gift-card balance the payment for this order. Opens the payment step
    (the "Change" by "Paying with"), turns the "Use Amazon gift card" toggle ON if it is off, and
    confirms with "Use this payment method". It never selects or confirms a credit card. This is
    best-effort selection; the real safety is that the order is only placed when the gift card covers
    the whole total (see the guard in cart_only_job). Returns a short note for the session trail."""
    # Open the payment method step. Some single-page checkouts already show the toggle inline, so a
    # missing "Change" link is not a failure — just carry on and look for the toggle where we are.
    link = payment_change_link(page)
    if link is not None:
        try:
            link.click()
            settle(page)
        except Exception:
            pass
    state = "gift card not shown"
    try:
        found = False
        for sel in ["input#ppw-giftCardApply", "input[name='ppw-giftCardApply']", "#ppw-giftCardApply input",
                    "[data-testid='gift-card-toggle'] input", "#gift-card-toggle input"]:
            el = first_visible(page, sel)
            if el is None:
                continue
            try:
                checked = (el.get_attribute("aria-checked") or "").lower()
                if checked == "":
                    checked = "true" if el.is_checked() else "false"
            except Exception:
                checked = ""
            if checked != "true":
                try:
                    el.click()
                    settle(page)
                except Exception:
                    pass
            state = "gift card on"
            found = True
            break
        if not found:
            # Positional: the switch in the same row as the "Use Amazon gift card" text (newer UI).
            rows = page.get_by_text("Use Amazon gift card", exact=False)
            for i in range(min(rows.count(), 4)):
                row = rows.nth(i)
                if not row.is_visible():
                    continue
                container = row.locator("xpath=ancestor::div[.//input or .//*[@role='switch']][1]")
                sw = container.locator("input[type='checkbox'], [role='switch']").first
                if sw.count() == 0:
                    sw = container.locator("input").first
                if sw.count() == 0:
                    continue
                try:
                    checked = (sw.get_attribute("aria-checked") or "").lower()
                    if checked == "":
                        checked = "true" if sw.is_checked() else "false"
                except Exception:
                    checked = ""
                if checked != "true":
                    try:
                        sw.click()
                        settle(page)
                    except Exception:
                        pass
                state = "gift card on"
                break
    except Exception:
        pass
    # Confirm the selection and return to the review. This only ever confirms the gift card.
    if click_text(page, ["Use this payment method"]):
        settle(page)
    return state


def place_order(page, label=""):
    """The ONLY place in this worker that buys. It runs only for a "place_order" run.
    It clicks Place your order once (and confirms Amazon's duplicate page once if that appears).
    The order counts as placed as soon as either Amazon's confirmation page shows, or a new order number
    appears in the account's order history, which is checked every 15 seconds in a second tab.
    Returns the Amazon order number."""
    import re

    expected = ""
    match = re.search(r"p-(\d{3}-\d{7}-\d{7})", page.url)
    if match:
        expected = match.group(1)

    # Note which orders the account already has, so the new one can be recognized.
    history, known = None, set()
    try:
        history = page.context.new_page()
        history.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=60000)
        # Read the existing orders until the list stops growing, so a slow or partial render never drops an
        # old order — if one is missed here it looks "new" after placing and gets grabbed as this order's number.
        known = set()
        for _ in range(6):
            time.sleep(2)
            seen = order_numbers(history)
            if seen and seen == known:
                break
            known = known | seen
        page.bring_to_front()
    except Exception:
        history = None

    look_around(page, 1, 3)  # look the order over before buying, like anyone would
    # Amazon can show a "Use this payment method" confirmation page before the final review. The card
    # is already selected, so confirm it to reach the Place your order button.
    button = first_visible(page, "#placeOrder, input[name='placeYourOrder1']")
    for _ in range(3):
        if button is not None:
            break
        if not confirm_payment_method(page):
            break
        look_around(page, 1, 2)
        button = first_visible(page, "#placeOrder, input[name='placeYourOrder1']")
    if button is None:
        raise Stop("Could not find Amazon's Place your order button. Nothing was ordered." + describe(page))
    # Last chance to honour an operator Cancel: one fresh progress ping (which reads the server's cancel
    # flag) the instant before the click. After button.click() the order is placed and cannot be unbought.
    pinger = current_job.get("progress")
    if pinger:
        pinger(note="final check before placing")
    if current_job.get("cancel"):
        raise Stop("Cancelled by the operator at the final step — not placed. Nothing was ordered.")
    current_job["place_clicked"] = True
    button.click()

    def new_in_history():
        if history is None:
            return ""
        try:
            history.reload(wait_until="domcontentloaded", timeout=45000)
            # Let the list fully render before diffing, so the new order is read against a complete "before" set.
            seen = set()
            for _ in range(4):
                time.sleep(1.5)
                cur = order_numbers(history)
                if cur and cur == seen:
                    break
                seen = seen | cur
            fresh = seen - known
        except Exception:
            return ""
        # The number in the checkout address is Amazon's purchase id, not the order number: never use it.
        fresh.discard(expected)
        if not fresh:
            return ""
        # Exactly one genuinely-new order is the normal case. If more than one appears (a stale/partial "before"
        # read), don't guess — leave it for re-link rather than risk grabbing an old order's number.
        if len(fresh) > 1:
            return ""
        return sorted(fresh)[0]

    order_id = ""
    on_confirmation = False
    confirmed_duplicate = False
    verify_tried = False
    handed_over = False
    handover_look = [0.0]
    started = time.time()
    last_look = started
    deadline = started + 240
    while time.time() < deadline and not order_id and not on_confirmation:
        time.sleep(1)
        try:
            address = page.url.lower()
            words = page_words(page, 600).lower()
        except Exception:
            continue
        if "thankyou" in address or "order placed" in words or "your order has been placed" in words or "thank you, your order" in words:
            on_confirmation = True
            break
        if "/duplicateorder" in address and not confirmed_duplicate:
            # Amazon noticed a recent order for the same item and holds this one as "pending" until it is confirmed.
            # Selling the same item to more than one buyer is normal here, so confirm it. This is done once.
            again = first_visible(page, "#placeOrder, input[name='placeYourOrder1']")
            if again is not None:
                pause(1.0, 2.0)
                again.click()
                confirmed_duplicate = True
                current_job["duplicate_confirmed"] = True
                deadline = time.time() + 240
        if not handed_over and human_check(page):
            # A plain "tick the box to continue" checkpoint: the worker ticks it and keeps going.
            if pass_human_checkbox(page):
                settle(page)
                last_look = time.time() - 15
                continue
            # Anything else (a real CAPTCHA) still needs a person. The worker shows the browser to the operator
            # and waits. The person ticks the box (and presses Place your order again if Amazon returns to checkout).
            handed_over = True

            def placed_now():
                nonlocal order_id, on_confirmation
                for tab in page.context.pages:
                    try:
                        if not tab.is_closed() and "thankyou" in tab.url.lower():
                            on_confirmation = True
                            return True
                    except Exception:
                        pass
                if time.time() - handover_look[0] >= 15:
                    handover_look[0] = time.time()
                    order_id = new_in_history() or order_id
                return bool(order_id)

            needs_person(page, label, "Amazon asks \"I am human\" before placing this order. Tick the box; if it returns to checkout, press Place your order.", placed_now)
            if on_confirmation or order_id:
                break
            deadline = max(deadline, time.time() + 45)
            last_look = time.time() - 15
            continue
        if "/cpe/" in address and not verify_tried:
            # "Verify payment": answer it before doing anything else, or Amazon cancels the order later.
            verify_tried = True
            # Snapshot the identity page the instant it shows, before the checkout advances past it — otherwise
            # the only picture kept ends up being the thank-you page it moves on to (so the evidence was useless).
            try:
                current_job["verify_shot"] = base64.b64encode(page.screenshot(type="jpeg", quality=55, full_page=False)).decode()
            except Exception:
                pass
            try:
                early = []
                for frame in page.frames:
                    try:
                        found = frame.evaluate(FRAME_FIELDS_JS)
                        early.append({"frame": frame.url.split("?")[0][-60:], "fields": [f["tag"] + ":" + f["type"] + " " + f["key"] for f in found.get("fields", [])], "buttons": found.get("buttons", []), "says": found.get("says", "")[:200]})
                    except Exception:
                        continue
                if early:
                    current_job["verify_seen"] = json.dumps(early)[:1800]
            except Exception:
                pass
            try:
                current_job["verify_note"] = verify_payment(page, label)
            except Exception as failure:
                current_job["verify_note"] = "payment verification could not be completed: " + str(failure)[:120]
            log("verify payment: " + str(current_job.get("verify_note")))
            deadline = max(deadline, time.time() + 120)
            last_look = time.time()  # give Amazon a moment to take the answer before leaving this page
            continue
        if time.time() - last_look >= 15:
            last_look = time.time()
            order_id = new_in_history()

    if on_confirmation:
        settle(page)
        try:
            import re
            said = re.search(r"((?:Arriving|Delivery|Estimated delivery|Delivering)\s*:?\s*[A-Z][a-z]+\.?,?\s+[A-Za-z]{3,9}\.?\s+\d{1,2}(?:\s*-\s*(?:[A-Za-z]{3,9}\.?\s+)?\d{1,2})?)", page_words(page, 3000))
            current_job["thankyou_estimate"] = " ".join(said.group(1).split())[:90] if said else ""
        except Exception:
            current_job["thankyou_estimate"] = ""
        # The real order number is the new one in Your Orders. The confirmation page's address carries the
        # purchase id (it looks like an order number and is not one), so that is left out.
        for _ in range(36):
            order_id = new_in_history()
            if order_id:
                break
            time.sleep(5)
        if not order_id:
            shown = order_numbers(page) - known - {expected}
            if len(shown) == 1:
                order_id = sorted(shown)[0]
        if not order_id:
            log("order placed, but its number is not in Your Orders yet; purchase id " + str(expected))
    elif not order_id:
        time.sleep(5)
        order_id = new_in_history()

    if not on_confirmation and not order_id:
        stopped_on = describe(page)
        raise Stop("Place your order was clicked, but no confirmation page and no new order in the order history after 4 minutes. The order MAY have been placed. Amazon stopped on:" + stopped_on)

    try:
        if history is not None:
            history.close()
    except Exception:
        pass
    return order_id


ESTIMATE_JS = """() => {
  const starts = /^(Arriving|Now expected|Expected|Delivered|Delivery estimate|Not yet shipped|Shipped|Out for delivery|Order received|Preparing for shipment)/i;
  const shown = (e) => e.offsetParent !== null;
  for (const e of document.querySelectorAll('h1,h2,h3,h4,[class*="primary-status" i],[class*="promise" i]')) {
    const t = (e.innerText || '').trim().replace(/\\s+/g, ' ');
    if (shown(e) && t.length < 90 && starts.test(t)) return t;
  }
  return '';
}"""


def click_text_in(scope, texts):
    """Like click_text, but only inside one part of the page (for example, one order's card)."""
    for text in texts:
        if any(word in text.lower() for word in NEVER_CLICK):
            raise Stop("Refused to click \"" + text + "\".")
        try:
            matches = scope.get_by_text(text, exact=True)
            for index in range(min(matches.count(), 4)):
                candidate = matches.nth(index)
                if not candidate.is_visible():
                    continue
                target = candidate
                try:
                    shell = candidate.locator("xpath=ancestor-or-self::*[self::a or self::button or @role='button' or contains(concat(' ', normalize-space(@class), ' '), ' a-button ')][1]")
                    if shell.count() > 0:
                        inner = shell.locator("input, button, a").first
                        target = inner if inner.count() > 0 else shell.first
                except Exception:
                    target = candidate
                try:
                    target.click(timeout=6000)
                except Exception:
                    target.click(timeout=6000, force=True)
                return True
        except Exception:
            continue
    return False


def capture_tracking(page, order_id):
    """After an order is placed: open that exact order on Amazon and take its picture. Keeps trying until the
    order itself is on screen (a brand-new order can take a minute to show, and Amazon sometimes answers
    "We're unable to load your order details"). Returns the delivery estimate. A picture is only ever taken of a
    page that shows this order. Never raises: the order is already placed."""
    estimate = ""
    current_job["shot"] = ""
    if not order_id:
        log("after ordering: Amazon did not show an order number, so the picture is left to the next order check")
        return estimate
    try:
        import re

        kind, card_words = open_order(page, order_id, tries=10, wait=12.0)
        if not kind:
            log("after ordering: order " + str(order_id) + " could not be opened on Amazon yet; the next order check takes its picture")
            return estimate
        if kind == "track":
            for _ in range(20):
                try:
                    seen = page.evaluate(ESTIMATE_JS)
                except Exception:
                    seen = ""
                if seen:
                    estimate = seen
                    break
                time.sleep(0.5)
            pause(1.0, 2.0)
            current_job["shot"] = picture(page, card_only=True)
        elif kind == "details":
            found = re.search(DATE_RE, page_words(page, 6000))
            estimate = " ".join(found.group(1).split())[:90] if found else ""
            # Crop to the delivery card only — never the details-page top, which shows the account's PII.
            current_job["shot"] = picture(page, card_only=True)
        else:  # the order's own card in Your Orders
            found = re.search(DATE_RE, card_words)
            estimate = " ".join(found.group(1).split())[:90] if found else ""
            card = order_card(page, order_id)
            if card is not None:
                card.scroll_into_view_if_needed(timeout=5000)
                current_job["shot"] = base64.b64encode(card.screenshot(type="jpeg", quality=70)).decode()
        if not estimate and card_words:
            found = re.search(DATE_RE, card_words)
            estimate = " ".join(found.group(1).split())[:90] if found else ""
        log("after ordering: order " + str(order_id) + " opened (" + kind + "), picture " + ("taken" if current_job.get("shot") else "missing"))
    except Exception as failure:
        log("could not capture the order picture: " + str(failure)[:200])
    return estimate


# ---------------------------------------------------------------- the regular look at placed orders

STATUS_JS = """() => {
  const names = ['Ordered', 'Shipped', 'Out for delivery', 'Delivered', 'On the way', 'Arriving today', 'Cancelled', 'Canceled', 'Not yet shipped', 'Preparing for shipment', 'Delayed', 'Running late', 'Undeliverable', 'Returned'];
  const shown = (e) => e.offsetParent !== null;
  for (const e of document.querySelectorAll('h1,h2,h3,h4,h5,[class*="milestone-primary" i],[class*="primary-status" i]')) {
    const t = (e.innerText || '').trim().replace(/\\s+/g, ' ');
    if (shown(e) && names.some((n) => t.toLowerCase() === n.toLowerCase())) return t;
  }
  return '';
}"""


def order_card(page, amazon_order_id):
    for selector in [".order-card", ".js-order-card", ".a-box-group", "li.order-card__list"]:
        try:
            found = page.locator(selector).filter(has_text=amazon_order_id)
            if found.count() > 0:
                return found.first
        except Exception:
            continue
    return None


CANCELLED = r"(?:orders?|items?|shipments?)\s+(?:has|have|was|were)\s+(?:been\s+)?cancell?ed|cancell?ed\s+by|we(?:'ve| have)?\s+cancell?ed|you(?:'ve| have)?\s+cancell?ed|your order was cancell?ed"


def cancel_words(words):
    """The sentence Amazon uses to say an order was cancelled, or "" when the page does not say that.
    The "Cancelled Orders" tab and "Cancel items" buttons do not count."""
    import re

    found = re.search(r"[^.!?]{0,70}(?:" + CANCELLED + r")[^.!?]{0,90}[.!?]?", words, re.I)
    return " ".join(found.group(0).split())[:180] if found else ""


def state_from_words(words, short=False):
    """`short` is for a small piece of text such as one order's card or a status heading, where the single
    word "Cancelled" is the status. For a whole page, only a full cancellation sentence counts."""
    import re

    low = words.lower()
    if cancel_words(words) or (short and re.search(r"\bcancell?ed\b(?!\s+orders)", low)):
        return "cancelled"
    if "delivered" in low and "not delivered" not in low and "to be delivered" not in low:
        return "delivered"
    if any(word in low for word in ["shipped", "on the way", "out for delivery", "arriving today", "in transit"]) and "not yet shipped" not in low:
        return "shipped"
    return "ordered"


def picture(page, card_only=True):
    """A picture of ONLY the delivery/tracking card (Arriving · Shipped · Delivered + the item). It never
    captures the top of an order page, which exposes the buyer name, shipping address, gift-card balance and
    payment method — that would let a client reverse-engineer the account. No card to crop → no picture."""
    try:
        heading = page.locator("text=/^(Arriving|Now expected|Expected|Delivered|Not yet shipped|Out for delivery|Shipped|On the way)/").first
        block = heading.locator("xpath=ancestor::*[contains(., 'Shipped') and contains(., 'Delivered')][1]")
        if block.count() > 0 and block.first.is_visible():
            return base64.b64encode(block.first.screenshot(type="jpeg", quality=70)).decode()
    except Exception:
        pass
    # 0.84.3: no progress card (a just-placed order's Track Package page reads "Order received · We will email you
    # when we have an estimated delivery date" and has no Shipped/Delivered tracker). Picture the page from its
    # status heading down instead, the way an operator would snap it. The crop starts just above the heading, so
    # Amazon's header with the account name is never in it.
    try:
        head = page.locator("text=/^(Order received|Order placed|Preparing for shipment|Not yet shipped|Arriving|Now expected|Expected|Delivered|Out for delivery|Shipped|On the way)/").first
        if head.count() > 0 and head.is_visible():
            head.scroll_into_view_if_needed(timeout=5000)
            box = head.bounding_box()
            view = page.viewport_size or {"width": 1280, "height": 900}
            if box:
                top = max(0, box["y"] - 60)
                height = max(200, min(760, view["height"] - top))
                shot = page.screenshot(type="jpeg", quality=70,
                                       clip={"x": 0, "y": top, "width": view["width"], "height": height})
                return base64.b64encode(shot).decode()
    except Exception:
        pass
    # Never a full page shot from the top: the header carries the account name, and the Your Orders list shows
    # other customers' orders. Nothing found → no picture; the watch retries and flags it after 15 minutes.
    return ""


ORDER_DETAILS = "https://www.amazon.com/gp/your-account/order-details?orderID="


def order_shot(page, number):
    """A screenshot guaranteed to show only THIS order. Makes sure we are on the order's own details page
    (which shows a single order), then takes the tracking-card crop or that single-order page. If it cannot get
    onto the order's own page, it crops just this order's card from the list, and otherwise returns nothing —
    it never captures a full Your Orders page, which would expose other customers' orders."""
    try:
        if not order_page_ok(page, number):
            page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
            settle(page)
    except Stop:
        raise
    except Exception:
        pass
    if order_page_ok(page, number):
        return picture(page, card_only=True)
    try:
        card = order_card(page, number)
        card.scroll_into_view_if_needed(timeout=5000)
        return base64.b64encode(card.screenshot(type="jpeg", quality=70)).decode()
    except Exception:
        return ""


def capture_delivery_photo(page):
    """When Amazon shows a 'Package was left...' delivery photo on the track page, open it and screenshot just
    the photo — the strongest proof of delivery. Returns a base64 JPEG, or '' if there's no photo or it can't
    be opened. Best-effort: never raises, so the normal card screenshot still stands if this finds nothing."""
    try:
        opener = None
        for sel in (
            "[data-testid='deliveryPhoto'] img", "[data-testid*='delivery-photo' i] img",
            "[data-testid*='delivery_photo' i] img", "img[alt*='delivery photo' i]",
            "[aria-label*='delivery photo' i]", "a:has-text('delivery photo')",
            "button:has-text('delivery photo')",
            "img[src*='photo-on-delivery' i]", "img[src*='photoondelivery' i]", "img[src*='PhotoOnDelivery' i]",
        ):
            el = first_visible(page, sel)
            if el is not None:
                opener = el
                break
        if opener is None:
            # Amazon changes its markup; fall back to the page's own shape. The delivery photo is a mid-sized
            # picture that is not a product image (those come from /images/I/) and not a map tile.
            try:
                imgs = page.locator("img")
                for i in range(min(imgs.count(), 40)):
                    im = imgs.nth(i)
                    try:
                        if not im.is_visible():
                            continue
                        src = (im.get_attribute("src") or "").lower()
                        if "/images/i/" in src or "map" in src or "tile" in src or "sprite" in src or src.startswith("data:image/svg"):
                            continue
                        b = im.bounding_box()
                        if b and 90 <= b["width"] <= 420 and 90 <= b["height"] <= 520:
                            opener = im
                            break
                    except Exception:
                        continue
            except Exception:
                opener = None
        if opener is None:
            return ""
        try:
            opener.scroll_into_view_if_needed(timeout=3000)
        except Exception:
            pass
        try:
            opener.click(timeout=5000)
        except Exception:
            try:
                opener.click(timeout=4000, force=True)
            except Exception:
                return ""
        pause(0.8, 1.6)
        # If the click went somewhere else (it was a link, not the photo), come back and give up quietly.
        try:
            if "progress-tracker" not in (page.url or "") and "ship-track" not in (page.url or "") and "track" not in (page.url or "").lower():
                page.go_back(wait_until="domcontentloaded", timeout=30000)
                return ""
        except Exception:
            return ""
        # Grab the largest visible image inside the opened popup.
        dialog = first_visible(page, "[role='dialog'], .a-popover-modal, [aria-modal='true']")
        target, best_area = None, 0
        if dialog is not None:
            imgs = dialog.locator("img")
            for i in range(min(imgs.count(), 8)):
                im = imgs.nth(i)
                try:
                    if not im.is_visible():
                        continue
                    box = im.bounding_box()
                    area = (box["width"] * box["height"]) if box else 0
                    if area > best_area:
                        target, best_area = im, area
                except Exception:
                    continue
        shot = ""
        if target is not None and best_area > 10000:  # ignore tiny icons; a real photo is large
            try:
                shot = base64.b64encode(target.screenshot(type="jpeg", quality=75)).decode()
            except Exception:
                shot = ""
        try:
            page.keyboard.press("Escape")
        except Exception:
            pass
        return shot
    except Exception:
        return ""


PHOTO_FIND_JS = r"""
() => {
  const out = [];
  const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; };
  const near = (n) => { let t = '', e = n; for (let i = 0; i < 5 && e; i++) { t = (e.getAttribute && ((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('data-testid') || '') + ' ' + (e.id || '') + ' ' + (e.className && e.className.baseVal === undefined ? e.className : ''))) + ' ' + t; e = e.parentElement; } return t.toLowerCase(); };
  const add = (n, src) => {
    if (!vis(n)) return;
    const r = n.getBoundingClientRect();
    if (r.width < 28 || r.height < 28 || r.width > 520 || r.height > 620) return;
    const s = (src || '').toLowerCase();
    if (!s || s.startsWith('data:image/svg') || /sprite|transparent-pixel|\/images\/g\/01\/|nav-|icon|logo|map|tile|staticmap/.test(s)) return;
    const a = n.closest('a');
    const href = a ? (a.getAttribute('href') || '').toLowerCase() : '';
    if (/\/dp\/|\/gp\/product|\/gp\/aw\/d\//.test(href)) return;            // a product picture
    if (n.closest('#navbar, header, footer, #navFooter, #rhf, [class*=carousel i], [data-component-type*=reco i]')) return;
    const words = ((n.getAttribute('alt') || '') + ' ' + near(n));
    let score = 0;
    if (/photo|proof|pod|deliver/.test(words)) score += 5;
    if (/photo|pod|deliver|amazonaws|s3\.|cloudfront|imageid|signature|x-amz/.test(s)) score += 4;
    if (!/\/images\/i\//.test(s)) score += 2; else score -= 3;
    const body = (n.closest('div,section') || document.body);
    if (/package was|left near|handed|delivered/i.test((body.innerText || '').slice(0, 400))) score += 1;
    n.setAttribute('data-dd-photo', String(out.length));
    out.push({ i: out.length, score, src: src, w: Math.round(r.width), h: Math.round(r.height), alt: (n.getAttribute('alt') || '').slice(0, 40) });
  };
  document.querySelectorAll('img').forEach((n) => add(n, n.currentSrc || n.src));
  document.querySelectorAll('div,span,a,button').forEach((n) => {
    const bg = getComputedStyle(n).backgroundImage || '';
    const m = bg.match(/url\(["']?(.*?)["']?\)/);
    if (m && m[1]) add(n, m[1]);
  });
  return out;
}
"""

PHOTO_BIG_JS = r"""
(thumb) => {
  let best = null, area = 0;
  const key = (thumb || '').split('?')[0].split('/').pop();
  document.querySelectorAll('img').forEach((n) => {
    const r = n.getBoundingClientRect();
    if (r.width < 220 || r.height < 220 || getComputedStyle(n).visibility === 'hidden') return;
    const s = (n.currentSrc || n.src || '');
    if (/sprite|map|tile|staticmap|\/images\/g\/01\//i.test(s)) return;
    const a = n.closest('a'); const href = a ? (a.getAttribute('href') || '') : '';
    if (/\/dp\/|\/gp\/product/i.test(href)) return;
    const inPop = !!n.closest("[role='dialog'], [aria-modal='true'], .a-popover, .a-modal-scroller, [class*=modal i], [class*=lightbox i], [class*=overlay i]");
    const same = key && s.indexOf(key) >= 0;
    if (!inPop && !same) return;
    const ar = r.width * r.height * (inPop ? 2 : 1);
    if (ar > area) { area = ar; best = n; }
  });
  document.querySelectorAll('[data-dd-big]').forEach((n) => n.removeAttribute('data-dd-big'));
  if (best) { best.setAttribute('data-dd-big', '1'); return true; }
  return false;
}
"""


def capture_delivery_photo_v2(page):
    """Finds Amazon's delivery photo thumbnail on the opened Track page (it is a small picture, sometimes only an
    icon), clicks it so it expands, and screenshots the expanded photo. If the expanded view cannot be found, the
    photo's own full-size picture is opened in a spare tab and screenshotted instead. Returns base64 JPEG or ''.
    Writes what it saw to the box log so a miss can be fixed from the log."""
    try:
        try:
            page.evaluate("() => window.scrollTo(0, 0)")
        except Exception:
            pass
        found = page.evaluate(PHOTO_FIND_JS) or []
        log("delivery photo: " + str(len(found)) + " candidate picture(s): " +
            " | ".join((str(c.get("score")) + " " + str(c.get("w")) + "x" + str(c.get("h")) + " " + str(c.get("alt") or "") + " " + str(c.get("src") or "")[:90]) for c in found[:8]))
        found = [c for c in found if (c.get("score") or 0) >= 3]
        if not found:
            return ""
        found.sort(key=lambda c: -(c.get("score") or 0))
        pick = found[0]
        src = str(pick.get("src") or "")
        was = page.url or ""
        thumb = page.locator("[data-dd-photo='" + str(pick.get("i")) + "']").first
        shot = ""
        try:
            thumb.scroll_into_view_if_needed(timeout=3000)
        except Exception:
            pass
        clicked = False
        for force in (False, True):
            try:
                thumb.click(timeout=4000, force=force)
                clicked = True
                break
            except Exception:
                continue
        if clicked:
            pause(1.2, 2.2)
            if (page.url or "") != was and "track" not in (page.url or "").lower():
                # The click opened another page: if that page is the photo itself, take it; then come back.
                try:
                    big = page.locator("img").first
                    box = big.bounding_box() if big else None
                    if box and box["width"] >= 220 and box["height"] >= 220:
                        shot = base64.b64encode(big.screenshot(type="jpeg", quality=80)).decode()
                except Exception:
                    shot = ""
                try:
                    page.go_back(wait_until="domcontentloaded", timeout=30000)
                except Exception:
                    pass
            else:
                for _ in range(6):
                    try:
                        if page.evaluate(PHOTO_BIG_JS, src):
                            shot = base64.b64encode(page.locator("[data-dd-big='1']").first.screenshot(type="jpeg", quality=80)).decode()
                            break
                    except Exception:
                        pass
                    time.sleep(0.6)
                try:
                    page.keyboard.press("Escape")
                except Exception:
                    pass
        if not shot and src.startswith("http"):
            # No expanded view found: open the photo's own picture full-size in a spare tab.
            spare = None
            try:
                spare = page.context.new_page()
                spare.goto(src, wait_until="load", timeout=30000)
                big = spare.locator("img").first
                box = big.bounding_box()
                if box and box["width"] >= 120 and box["height"] >= 120:
                    shot = base64.b64encode(big.screenshot(type="jpeg", quality=80)).decode()
            except Exception as failure:
                log("delivery photo: could not open the picture itself: " + str(failure)[:120])
            finally:
                try:
                    if spare:
                        spare.close()
                except Exception:
                    pass
        log("delivery photo: " + ("saved (" + str(len(shot) // 1366) + " KB)" if shot else "found a thumbnail but could not expand it"))
        return shot
    except Exception as failure:
        log("delivery photo: " + str(failure)[:160])
        return ""


def read_tracking(page, result, card_words=""):
    """Reads the opened Track package page into `result`: state, delivery window, tracking number, carrier, picture."""
    import re

    settle(page)
    status, estimate = "", ""
    for _ in range(20):
        try:
            status = page.evaluate(STATUS_JS)
            estimate = page.evaluate(ESTIMATE_JS)
        except Exception:
            pass
        if status or estimate:
            break
        time.sleep(0.5)
    pause(1.0, 2.0)
    words = page_words(page, 2500)
    result["state"] = state_from_words(status or estimate or card_words, short=True)
    result["delivery_estimate"] = estimate[:90]
    result["note"] = (status or estimate)[:120]
    found = re.search(r"Tracking (?:ID|number|#)\s*:?\s*([A-Z0-9]{8,34})", words, re.I)
    if found:
        result["tracking_number"] = found.group(1)
    found = re.search(r"(?:Shipped with|Delivery by|Carrier:?)\s+([A-Za-z][A-Za-z .&-]{1,28}?)(?=\s+(?:Tracking|See|Your|$))", words)
    if found:
        result["carrier"] = found.group(1).strip()
    # A live tracking number means the parcel has left Amazon, even when the tracking page headlines the
    # arrival date ("Arriving Monday") instead of the word "Shipped". Treat it as shipped unless the page
    # still says it has not gone out yet.
    if result["state"] == "ordered" and result.get("tracking_number"):
        low = (str(status) + " " + str(estimate) + " " + words).lower()
        if not any(p in low for p in ["not yet shipped", "not yet dispatched", "preparing for shipment", "preparing to ship", "label created", "not yet been shipped"]):
            result["state"] = "shipped"
    result["screenshot"] = picture(page, card_only=True)
    # A delivered parcel gets TWO pictures, sent separately:
    #   1. "screenshot": the delivered view — the status card ("Delivered today · left near the front door") with
    #      the map — cropped below Amazon's header so no account name or navigation shows.
    #   2. "delivery_photo_image": Amazon's own delivery photo, opened full size and captured on its own, so the
    #      client has a clear picture to hand a buyer. No photo on the page → delivery_photo is False.
    # It also reads where the parcel was left and, when the page says it, the delivery time.
    if result.get("state") == "delivered":
        view = delivery_view_shot(page)
        if view:
            result["screenshot"] = view
        left = re.search(r"(Your package was [^.]{4,110}\.|Package was [^.]{4,110}\.|Handed [^.]{4,110}\.|Left [^.]{4,110}\.)", words)
        if left:
            result["delivered_where"] = left.group(1).strip()[:140]
        at = re.search(r"Delivered[^.]{0,90}?(\d{1,2}:\d{2}\s?[AaPp]\.?[Mm]\.?)", words)
        if at:
            result["delivered_time"] = at.group(1).strip()
        photo = capture_delivery_photo_v2(page) or capture_delivery_photo(page)
        if photo:
            result["delivery_photo_image"] = photo
            result["delivery_photo"] = True
        else:
            result["delivery_photo"] = False
    return result


def delivery_view_shot(page):
    """The delivered tracking view (status card + map) with Amazon's header cropped off. A page screenshot never
    includes the browser's address bar; the crop also removes Amazon's own navigation, which shows the account
    name. If the header cannot be found, returns '' so the caller keeps the safe card-only picture."""
    try:
        page.evaluate("window.scrollTo(0, 0)")
        pause(0.4, 0.9)
        box = page.evaluate("""() => {
          let bottom = 0;
          for (const s of ['#navbar', '#navbar-main', '#nav-belt', '#nav-main', '#nav-subnav', 'header']) {
            for (const e of document.querySelectorAll(s)) {
              if (e.offsetParent === null) continue;
              const r = e.getBoundingClientRect();
              if (r.top < 200 && r.bottom > bottom && r.bottom < window.innerHeight * 0.45) bottom = r.bottom;
            }
          }
          return {top: Math.ceil(bottom), w: window.innerWidth, h: window.innerHeight};
        }""")
        top, width, height = int(box.get("top") or 0), int(box.get("w") or 0), int(box.get("h") or 0)
        if top <= 0 or width < 300 or height - top < 220:
            return ""
        clip = {"x": 0, "y": top, "width": width, "height": height - top}
        return base64.b64encode(page.screenshot(type="jpeg", quality=78, clip=clip)).decode()
    except Exception:
        return ""


def order_summary_text(page):
    """The order's cost-summary text. Classic page (#od-subtotals) first; otherwise the window of the page around
    the final total, which covers the newer business "/your-orders/order-details" layout too."""
    import re
    for selector in ["#od-subtotals", "#odSubTotals", "[data-component='orderSummary']", "#order-summary"]:
        try:
            loc = page.locator(selector)
            if loc.count() > 0:
                candidate = " ".join(loc.first.inner_text(timeout=4000).split())
                if "$" in candidate and re.search(r"(grand |order )?total", candidate, re.I):
                    return candidate
        except Exception:
            continue
    try:
        body = " ".join(page.locator("body").first.inner_text(timeout=6000).split())
    except Exception:
        return ""
    # The summary sits around the final total; take a window there so stray item prices are not read.
    anchor = None
    for m in re.finditer(r"grand total|order total|order summary", body, re.I):
        anchor = m
    if anchor:
        return body[max(0, anchor.start() - 420):anchor.end() + 140]
    return body


def read_order_totals(page):
    """Reads the cost summary off an order's own details page (Subtotal / Shipping / Tax / Grand Total), so a
    manual order gets its real COGS and tax, not just a placeholder. Returns a dict with any it could read."""
    import re
    text = order_summary_text(page)
    if not text:
        return {}

    def money(pattern):
        m = re.search(r"(?:" + pattern + r")[^$A-Za-z0-9]{0,18}\$\s*([0-9,]+\.[0-9]{2})", text, re.I)
        return float(m.group(1).replace(",", "")) if m and m.group(1) else None

    totals = {}
    for key, pat in (
        ("items", r"item\(?s\)?\s*subtotal|subtotal(?:\s*\(\d+[^)]*\))?"),
        ("shipping", r"shipping(?: ?&? ?handling)?"),
        ("tax", r"(?<!before )(?:estimated )?tax(?: to be collected)?"),  # not "Total before tax"
        ("total", r"grand total|order total"),
    ):
        value = money(pat)
        if value is not None:
            totals[key] = value
    return totals


DATE_RE = r"((?:Arriving|Now expected|Expected|Delivery estimate|Estimated delivery|Delivery|Delivered):?\s+(?:today|tomorrow|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day(?:,?\s+[A-Za-z]{3,9}\.?\s+\d{1,2})?|[^.|\d]{0,30}?\d{1,2}(?:\s*-\s*(?:[A-Za-z]+\.?\s+)?\d{1,2})?))"


def order_page_ok(page, number, tracking=False):
    """True only when the page on screen really shows this order (not Amazon's "unable to load" page)."""
    try:
        low = page_words(page, 4000).lower()
        if "unable to load" in low:
            return False
        if "/ap/signin" in page.url or "sign in or create account" in low or "enter mobile number or email" in low:
            return False
        if number in page.url or number in page.content():
            return True
        if tracking:
            return bool(page.evaluate(STATUS_JS) or page.evaluate(ESTIMATE_JS))
    except Exception:
        pass
    return False


def open_order(page, number, tries=2, wait=6.0, direct=False):
    """Gets one specific order on screen, the way a person would: Your Orders, that order, Track package
    (or View order details). Tries again when the order is not showing yet or Amazon says it cannot load it.
    Returns (kind, the order card's words). kind is "track", "details", "list" (only the order's card in
    Your Orders could be shown) or "" when the order could not be seen at all.
    direct=True (used for a status check) goes straight to the order's own page first, since a check already
    has the order number: same read, fewer page loads. If that page does not show the order, it falls through
    to the Your Orders walk below so nothing that worked before is lost."""
    card_words = ""
    if direct:
        try:
            page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            if order_page_ok(page, number):
                words = page_words(page, 6000)
                if account_hold(words):
                    current_job["account_on_hold"] = True
                    current_job["hold_words"] = hold_sentence(words)
                    current_job["order_on_hold"] = number
                    return "hold", words
                if state_from_words(words) != "cancelled" and click_text(page, ["Track package", "Track Package"]):
                    settle(page)
                    if order_page_ok(page, number, tracking=True):
                        return "track", words
                    page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                    settle(page)
                if order_page_ok(page, number):
                    return "details", words
        except Stop:
            raise
        except Exception as failure:
            log("opening order " + number + " directly: " + str(failure)[:160])
    for attempt in range(tries):
        last = attempt == tries - 1
        try:
            page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            look_around(page, 1, 2)  # scan Your Orders like a person: the mouse moves and the page scrolls
            card = order_card(page, number)
            try:
                listing = page_words(page, 5000)
                if "your orders" in listing.lower() and "/ap/signin" not in page.url:
                    current_job["account_on_hold"] = account_hold(listing)
                    if current_job["account_on_hold"]:
                        current_job["hold_words"] = hold_sentence(listing)
            except Exception:
                pass
            if card is not None:
                try:
                    card_words = " ".join(card.inner_text(timeout=5000).split())
                except Exception:
                    card_words = ""
                if account_hold(card_words) or (current_job.get("account_on_hold") and state_from_words(card_words, short=True) == "ordered" and "track package" not in card_words.lower()):
                    # "Order on hold - Verify your account": show exactly that, banner and order together.
                    current_job["order_on_hold"] = number
                    try:
                        page.evaluate("window.scrollTo(0, 0)")
                    except Exception:
                        pass
                    return "hold", card_words
                if state_from_words(card_words, short=True) != "cancelled" and click_text_in(card, ["Track package", "Track Package"]):
                    settle(page)
                    if order_page_ok(page, number, tracking=True):
                        return "track", card_words
                    page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
                    settle(page)
                    card = order_card(page, number)
                if card is not None and click_text_in(card, ["View order details", "Order details", "View order"]):
                    settle(page)
                    if order_page_ok(page, number):
                        return "details", card_words
                if last:
                    page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
                    settle(page)
                    if order_card(page, number) is not None:
                        return "list", card_words
            else:
                current_job["unlisted"] = number
                log("order " + number + " is not in the list; orders listed: " + ", ".join(sorted(order_numbers(page)))[:200])
                try:
                    newest = page.locator(".order-card, .js-order-card").first
                    if attempt == 0 and newest.count() > 0:
                        log("newest order in the list reads: " + " ".join(newest.inner_text(timeout=5000).split())[:260])
                except Exception:
                    pass
                # Not on the first page of Your Orders (older order), or too new to be listed: its own address.
                page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                settle(page)
                if order_page_ok(page, number):
                    try:
                        if state_from_words(page_words(page, 6000)) != "cancelled" and click_text(page, ["Track package", "Track Package"]):
                            settle(page)
                            if order_page_ok(page, number, tracking=True):
                                return "track", card_words
                            page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                            settle(page)
                    except Stop:
                        raise
                    except Exception:
                        pass
                    if order_page_ok(page, number):
                        return "details", card_words
        except Stop:
            raise
        except Exception as failure:
            log("opening order " + number + ": " + str(failure)[:160])
        log("order " + number + " is not showing on Amazon yet (try " + str(attempt + 1) + " of " + str(tries) + ")")
        if not last:
            time.sleep(wait)
    return "", card_words


def order_gone(page, number, listed_only=False):
    """After an order could not be opened: is it really gone from the account?
    Returns ("cancelled", picture) when it is found under Cancelled Orders, ("missing", picture of Your Orders)
    when Your Orders loads normally and the order is nowhere in the account, or ("", "") when Amazon simply
    did not load properly this time."""
    try:
        page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        low = page_words(page, 5000).lower()
        if "/ap/signin" in page.url or "unable to load" in low or "your orders" not in low:
            return "", ""
        listed = order_numbers(page)
        if number in listed:
            return "", ""
        loaded = bool(listed) or "0 orders" in low or "not placed any orders" in low or "no orders" in low
        if not loaded:
            return "", ""
        list_shot = picture(page, card_only=False)
        # A full first page means there may be more orders further back: look at the next two pages as well.
        cards = 0
        try:
            cards = page.locator(".order-card, .js-order-card").count()
        except Exception:
            pass
        start = 10
        while cards >= 10 and start <= 20:
            page.goto(ACCOUNT_PAGE + "?startIndex=" + str(start), wait_until="domcontentloaded", timeout=90000)
            settle(page)
            if number in order_numbers(page):
                return "", ""
            try:
                cards = page.locator(".order-card, .js-order-card").count()
            except Exception:
                cards = 0
            start += 10
        if cards >= 10:
            return "", ""  # a long order history: not being on the first pages proves nothing
        if start > 10:
            page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
            settle(page)
        # Amazon keeps cancelled orders on their own tab.
        try:
            if click_text(page, ["Cancelled Orders", "Cancelled orders", "Canceled Orders"]):
                settle(page)
                card = order_card(page, number)
                if card is not None or number in order_numbers(page):
                    shot = ""
                    try:
                        if card is not None:
                            card.scroll_into_view_if_needed(timeout=5000)
                            shot = base64.b64encode(card.screenshot(type="jpeg", quality=70)).decode()
                    except Exception:
                        shot = ""
                    return "cancelled", shot or picture(page, card_only=False)
        except Stop:
            raise
        except Exception:
            pass
        if listed_only:
            return "missing", list_shot
        # Its own page: when that does not show the order either, it is no longer in the account.
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        low = page_words(page, 4000).lower()
        if "/ap/signin" in page.url or "sign in or create account" in low:
            return "", ""
        if number in page.content() and "unable to load" not in low and "can't find" not in low and "cannot find" not in low and "couldn't find" not in low:
            return "", ""
        return "missing", list_shot
    except Stop:
        raise
    except Exception as failure:
        log("looking for a missing order " + number + ": " + str(failure)[:160])
        return "", ""


def account_hold(words):
    """Amazon has put the whole account on hold ("Verify your account - We've detected unusual account activity.
    Existing orders are on hold and new orders will be cancelled") or this order ("Order on hold")."""
    low = " ".join((words or "").lower().split())
    return ("order on hold" in low or "orders are on hold" in low or "unusual account activity" in low
            or ("verify your account" in low and "on hold" in low))


def hold_sentence(words):
    """Amazon's own words for the hold, for the error shown to the operator."""
    import re

    flat = " ".join((words or "").split())
    found = re.search(r"(We've detected unusual account activity[^.]*\.[^.]*\.)", flat)
    if found:
        return found.group(1)[:220]
    return "Amazon put this order on hold until the account is verified"


def needs_verify(words):
    """Amazon is holding the order until the card is verified ("Your bank requires verification for the card...")."""
    low = (words or "").lower()
    return "requires verification" in low or "verify payment" in low or "verify your card" in low


def in_frames(page, selector):
    """The first visible match for a selector, looking through the page and every frame in it."""
    for frame in page.frames:
        try:
            found = frame.locator(selector)
            for index in range(min(found.count(), 6)):
                if found.nth(index).is_visible():
                    return frame, found.nth(index)
        except Exception:
            continue
    return None, None


def frames_summary(page):
    """What each frame shows (field names and button words only, never values), for the log."""
    seen = []
    for frame in page.frames:
        try:
            found = frame.evaluate(FRAME_FIELDS_JS)
            seen.append({"frame": frame.url.split("?")[0][-50:], "fields": [f["tag"] + ":" + f["type"] + " " + f["key"] for f in found.get("fields", [])][:12],
                         "buttons": found.get("buttons", [])[:12], "says": found.get("says", "")[:160]})
        except Exception:
            continue
    return json.dumps(seen)[:1500]


def resolve_verify(page, number, label):
    """The worker's own steps first; when they do not get through, the AI helper works the same pages."""
    verified, why = resolve_verify_steps(page, number, label)
    if verified or why in ("the order page did not load", "no verification is being asked for"):
        return verified, why
    try:
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        if not order_page_ok(page, number):
            return False, why
        if not needs_verify(page_words(page, 6000)):
            return True, "payment verified"
        outcome, said = assist(page, label, GOAL_VERIFY_ORDER + " The order number is " + number + ".")
        if outcome == "off":
            return False, why
        if outcome == "stop":
            return False, said
        time.sleep(4)
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        if order_page_ok(page, number) and not needs_verify(page_words(page, 6000)):
            return True, "payment verified (AI helper)"
        return False, "Amazon still asks to verify the payment"
    except Stop:
        raise
    except Exception as failure:
        log("verify payment with the AI helper could not be completed: " + str(failure)[:200])
        return False, why


def resolve_verify_steps(page, number, label):
    """Answers Amazon's "Verify payment" on a placed order, the way a person does:
    order page -> Verify payment -> pick the card on file -> re-enter its number -> Verify card.
    Uses the card details saved on the account. Returns (verified, short note). The card number is typed
    into Amazon only; it is never logged."""
    import re

    try:
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        if not order_page_ok(page, number):
            return False, "the order page did not load"
        if not needs_verify(page_words(page, 6000)):
            return True, "no verification is being asked for"
        card = call("/api/worker/v1/accounts/card", {"account": label})
        digits = re.sub(r"\D", "", str(card.get("number") or ""))
        if not card.get("saved") or len(digits) < 12:
            return False, "no card details are saved on this account"
        last4 = digits[-4:]
        if not click_text(page, ["Verify payment", "Verify Payment"]):
            return False, "the Verify payment button could not be clicked"
        settle(page)

        # "Select a payment method": pick the card on file, then its number box appears.
        frame, box = None, None
        for attempt in range(30):
            frame, box = in_frames(page, "input[placeholder*='ending in' i]")
            if box is not None:
                break
            if attempt % 5 == 0:
                for owner in page.frames:
                    try:
                        row = owner.get_by_text(re.compile(r"ending in\s*" + last4)).first
                        if row.count() > 0 and row.is_visible():
                            radio = row.locator("xpath=ancestor::*[.//input[@type='radio']][1]//input[@type='radio']").first
                            if radio.count() > 0:
                                radio.check(timeout=4000, force=True)
                            else:
                                row.click(timeout=4000)
                            break
                    except Exception:
                        continue
            time.sleep(1)
        if box is None:
            log("verify payment: the card number box did not appear; the page shows: " + frames_summary(page))
            return False, "the card number box did not appear"

        box.click()
        box.fill("")
        box.type(digits, delay=70)
        pause(0.4, 0.9)
        typed = re.sub(r"\D", "", box.input_value())
        if len(typed) != len(digits):
            box.fill(digits)
        if not click_text_in(frame.locator("body"), ["Verify card", "Verify Card"]):
            log("verify payment: no Verify card button; the page shows: " + frames_summary(page))
            return False, "the Verify card button could not be clicked"
        log("verify payment: card number entered and Verify card clicked for order " + number)

        # Amazon may then ask to confirm the payment method for the order. Never a buy button.
        for _ in range(20):
            time.sleep(1.5)
            moved = False
            for owner in page.frames:
                try:
                    if click_text_in(owner.locator("body"), ["Use this payment method", "Continue"]):
                        moved = True
                        break
                except Stop:
                    raise
                except Exception:
                    continue
            if moved or "order-details" in page.url or "order-history" in page.url:
                break
        settle(page)
        time.sleep(4)
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        if order_page_ok(page, number) and not needs_verify(page_words(page, 6000)):
            return True, "payment verified"
        log("verify payment: Amazon still asks after the attempt; the page shows: " + frames_summary(page))
        return False, "Amazon still asks to verify the payment"
    except Stop:
        raise
    except Exception as failure:
        log("verify payment could not be completed: " + str(failure)[:200])
        return False, "the verification could not be completed"


def check_order(page, order):
    """One order's look at Amazon, plus one more question when the order is not in Your Orders: Amazon sometimes
    takes an order out of the account while its own page still opens and says "Ordered". Such an order is reported
    as missing (or cancelled, when it is under Cancelled Orders) instead of ordered."""
    current_job["unlisted"] = ""
    current_job["account_on_hold"] = None
    current_job["order_on_hold"] = ""
    current_job["hold_words"] = ""
    result = check_order_look(page, order)
    number = order["amazon_order_id"]
    if result.get("human") and order.get("_label"):
        # Amazon's "I am human" box: say so at once, and keep this browser open live so the person can tick it.
        # When they have, the order is looked at again right away.
        try:
            call("/api/worker/v1/orders/" + str(order.get("id") or "") + "/check", dict(result, screenshot=result.get("screenshot", "")))
        except Exception:
            pass
        try:
            call("/api/worker/v1/orders/" + str(order.get("id") or "") + "/check",
                 {"step": "Amazon shows the \"I am human\" box · waiting for you: Accounts > " + order["_label"] + " > Go to live browser"}, timeout=15)
        except Exception:
            pass
        answered = needs_person(page, order["_label"], "Amazon shows its \"I am human\" box. Tick it and the worker carries on.",
                                lambda: not human_check(page), minutes=15 if order.get("_tries") else 8)
        if answered:
            report(order["_label"], robot_check=False, session_state="signed_in", error="")
            result = check_order_look(page, order)
    result.pop("human", None)
    if current_job.get("account_on_hold") is not None:
        result["account_on_hold"] = bool(current_job["account_on_hold"])
        if current_job["account_on_hold"]:
            result["account_hold_words"] = current_job.get("hold_words") or ""
    if current_job.get("unlisted") == number and result.get("state") == "ordered" and not result.get("missing") and not order.get("_tries"):
        try:
            gone, shot = order_gone(page, number, listed_only=True)
        except Stop:
            raise
        except Exception:
            gone, shot = "", ""
        if gone == "cancelled":
            log("order " + number + " is under Cancelled Orders")
            result.update({"state": "cancelled", "note": "", "screenshot": shot})
        elif gone == "missing":
            # The order's own page opens and shows a live order, so it stands. Amazon sometimes leaves an order out of
            # the Your Orders list while it is still on its way (DD-100002 shipped the morning after it vanished from the list).
            # An order counts as gone only when its own page no longer shows it either (see order_gone).
            log("order " + number + " is not in the Your Orders list, but its own page shows it: it stands")
    current_job["unlisted"] = ""
    # 0.84.1: a check that read the order but came back without a picture tries once more for one, on this
    # order's own page only (order_shot never captures a full Your Orders page). DiceDrop also retries the
    # whole check every minute for 15 minutes, then flags the order "no screenshot" for the operator.
    if result.get("state") in ("ordered", "shipped", "delivered") and not result.get("screenshot") \
            and not result.get("unseen") and not result.get("missing"):
        try:
            # 0.84.4: a just-placed order shows its status ("Order received") only on Track Package, not on Order
            # Details. Click Track package first, the way a person would, and picture that page.
            try:
                if not order_page_ok(page, number):
                    page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                    settle(page)
                if order_page_ok(page, number) and click_text(page, ["Track package", "Track Package"]):
                    settle(page)
                    result["shot_via"] = "track package"
                    # 0.84.5: the "Order received" Track Package page carries no order number and no delivery
                    # estimate, so it is never "recognised" as this order's page. It was reached by clicking this
                    # order's own Track package button, so it is this order: snap it below Amazon's header.
                    result["screenshot"] = picture(page, card_only=True) or below_header_shot(page)
                    if result["screenshot"]:
                        log("order " + number + ": no picture on the first look, took one from Track Package")
                else:
                    result["shot_via"] = "no Track package button on the order page"
            except Stop:
                raise
            except Exception as failure:
                result["shot_via"] = "Track package failed: " + str(failure)[:60]
            if not result.get("screenshot"):
                result["screenshot"] = order_shot(page, number) or ""
            if result["screenshot"]:
                log("order " + number + ": no picture on the first look, took one from the order's own page")
        except Stop:
            raise
        except Exception:
            pass
        if not result.get("screenshot"):
            result["shot_error"] = why_no_shot(page, number)
            try:
                path = re.sub(r"[?#].*$", "", (page.url or "").replace("https://www.amazon.com", ""))[:60]
            except Exception:
                path = ""
            result["shot_error"] += " · tried: " + str(result.get("shot_via") or "nothing") + (" · ended on " + path if path else "")
            log("order " + number + ": no screenshot · " + result["shot_error"])
    return result


def below_header_shot(page):
    """0.84.5: the page as the operator snaps it, from just below Amazon's header (which carries the account
    name) down. Only used on a page reached from this order's own Track package button."""
    try:
        page.evaluate("window.scrollTo(0, 0)")
        top = 120
        nav = page.locator("#navbar, #navbar-main, header#navbar-main, #nav-belt").first
        if nav.count() > 0:
            box = nav.bounding_box()
            if box:
                top = int(box["y"] + box["height"]) + 4
        view = page.viewport_size or {"width": 1280, "height": 900}
        height = max(200, min(800, view["height"] - top))
        shot = page.screenshot(type="jpeg", quality=70, clip={"x": 0, "y": top, "width": view["width"], "height": height})
        return base64.b64encode(shot).decode()
    except Stop:
        raise
    except Exception:
        return ""


def why_no_shot(page, number):
    """0.84.2: one plain sentence on why no picture could be taken, for the operator's "retry screenshot"."""
    try:
        if not order_page_ok(page, number):
            url = (page.url or "")
            if "/ap/signin" in url:
                return "Amazon asked to sign in again before the order page would open"
            return "could not open the order's own page on Amazon"
        heading = page.locator("text=/^(Order received|Order placed|Preparing for shipment|Arriving|Now expected|Expected|Delivered|Not yet shipped|Out for delivery|Shipped|On the way)/")
        if heading.count() == 0:
            words = " ".join(page_words(page, 1500).split())
            found = re.search(r"(Order received|Order placed|Preparing for shipment|Not yet shipped|Payment (?:pending|declined)[^.]{0,40})", words, re.I)
            seen = (" (Amazon shows: " + found.group(1) + ")") if found else ""
            return "no tracking card on the order page yet" + seen + " · only that card is ever pictured, so nothing safe to crop"
        return "the tracking card is on the page but the picture of it came back empty"
    except Stop:
        raise
    except Exception as failure:
        return "could not look at the page: " + str(failure)[:80]


def check_order_look(page, order):
    """Looks one placed order up on Amazon the way a person would: Your Orders, that order, Track package.
    Returns what Amazon shows: state (ordered, shipped, delivered, cancelled), the delivery estimate, the
    tracking number and carrier when shown, a short note, and a picture. The picture is only ever of a page
    that shows this order; when the order cannot be opened, nothing is reported as changed."""
    import re

    number = order["amazon_order_id"]
    result = {"state": order.get("status") if order.get("status") in ("ordered", "shipped") else "ordered",
              "delivery_estimate": "", "tracking_number": "", "carrier": "", "note": "", "screenshot": ""}

    # First, the order's own page: that is where Amazon puts "Your bank requires verification" and the
    # Verify payment button. (The tracking view, which is looked at next, does not show it.) Only for orders
    # that have not shipped. Right after an order whose checkout asked for verification, look a few times:
    # the notice can take a minute to appear.
    # Only teleport to the order's own page when a verify notice is expected (right after placing). On a routine
    # check we do not deep-link at all: open_order walks Your Orders like a person, and the verify notice is still
    # caught below from the order page once it is open.
    seen_hold = False
    if order.get("status") != "shipped" and order.get("_verify_expected"):
        for look in range(4):
            try:
                page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                settle(page)
                if order_page_ok(page, number) and needs_verify(page_words(page, 6000)):
                    seen_hold = True
                    break
            except Stop:
                raise
            except Exception:
                pass
            if order.get("_verify_expected") and look < 3:
                time.sleep(15)
    if seen_hold:
        log("order " + number + ": Amazon is asking to verify the payment")

    kind, card_words = ("details", "") if seen_hold else open_order(page, number, tries=int(order.get("_tries") or 3), wait=float(order.get("_wait") or 6.0))
    if not kind:
        gone, shot = order_gone(page, number)
        if gone == "cancelled":
            log("order " + number + " is under Cancelled Orders")
            result.update({"state": "cancelled", "note": "", "screenshot": shot})
            return result
        if gone == "missing":
            # Your Orders loads fine and this order is not in the account. DiceDrop marks it after it is missing three checks in a row.
            log("order " + number + " is not in the Amazon account any more (Your Orders loaded, order not listed, its page does not show it)")
            result.update({"missing": True, "screenshot": shot})
            return result
        # Nobody can see this order right now. That is never left as a quiet "Ordered": the picture of what Amazon shows
        # goes with the report, and DiceDrop turns the order into an error (at once for a just-placed order).
        # First: an order that will not open is exactly what a locked account looks like. Amazon can land its
        # "Account on hold" screen a moment after the page first loads, so the order's own page is opened once more
        # and looked at again here, after it has had time to settle. A lost account stops the job and is reported as lost.
        try:
            pause(1.5, 2.5)
            account_lost_check(page)
            page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
            pause(3.0, 4.0)
            account_lost_check(page)
        except Stop:
            raise
        except Exception as failure:
            log("order " + number + ": second look for an account hold failed: " + str(failure)[:120])
        if human_check(page):
            log("order " + number + ": Amazon is asking this account to confirm a person is there")
            # Its own name, so it is never mistaken for Amazon's "Verify your account" hold.
            result.update({"state": "verify", "note": "Human check", "attempted": False, "human": True,
                           "verify_detail": "Amazon shows its \"I am human\" box on this account. Tick it in the account's live browser; the order itself is not on hold.",
                           "screenshot": picture(page, card_only=False)})
            if order.get("_label"):
                report(order["_label"], robot_check=True, session_state="verification",
                       error="Amazon shows its \"I am human\" box. Open the live browser and tick it.")
            return result
        log("order " + number + " could not be found on Amazon (not in Your Orders, and its own page did not open)")
        try:
            said = " · Amazon showed: " + page_words(page, 160)
        except Exception:
            said = ""
        result.update({"unseen": True, "fresh": bool(order.get("_tries")), "screenshot": picture(page, card_only=False),
                       "verify_detail": "the order is not in Your Orders and its own page does not open" + said})
        return result

    if kind == "hold":
        # Amazon wants the account itself verified. Only the account's owner can do that: report it, with the picture.
        log("order " + number + ": Amazon has the order on hold until the account is verified")
        result.update({"state": "verify", "note": "Verify Account", "attempted": False,
                       "verify_detail": current_job.get("hold_words") or hold_sentence(card_words),
                       "screenshot": picture(page, card_only=False)})
        if order.get("_label"):
            report(order["_label"], session_state="verification", error="Amazon asks to verify the account (unusual account activity). Its orders are on hold.")
        return result

    # Amazon holding the order for card verification: try to answer it (twice at most), otherwise report it.
    asked = seen_hold or needs_verify(card_words) or (kind != "list" and needs_verify(page_words(page, 6000)))
    if asked:
        attempts = int(order.get("verify_attempts") or 0)
        label = order.get("_label") or ""
        verified, why = (False, "left for a person after two tries")
        tried = False
        if label and attempts < 2:
            tried = True
            verified, why = resolve_verify(page, number, label)
            log("order " + number + " verify payment: " + why)
        if not verified:
            try:
                page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
                settle(page)
            except Exception:
                pass
            result.update({"state": "verify", "note": "Verify Payment", "attempted": tried, "verify_detail": why,
                           "screenshot": picture(page, card_only=False) if order_page_ok(page, number) else ""})
            return result
        result["verified"] = True
        kind, card_words = open_order(page, number, tries=2, wait=5.0)
        if not kind:
            result["state"] = "ordered"
            return result
    if kind == "track":
        result["state"] = "ordered"
        read_tracking(page, result, card_words)
        add_order_costs(page, result, number, order)
        return result

    words = card_words if kind == "list" else page_words(page, 6000)
    from_card = state_from_words(card_words, short=True) if card_words else "ordered"
    result["state"] = from_card if from_card != "ordered" else state_from_words(words, short=(kind == "list"))
    if result["state"] == "cancelled":
        result["note"] = ""  # the status itself says it: Cancelled by Amazon
    else:
        found = re.search(r"((?:Delivered|Shipped|On the way|Out for delivery)[^.]{0,60})", card_words + " " + words)
        result["note"] = found.group(1).strip()[:120] if found else ""
        dated = re.search(DATE_RE, card_words + " " + words)
        if dated:
            result["delivery_estimate"] = " ".join(dated.group(1).split())[:90]
        else:
            log("no delivery date found for " + number + " (" + kind + "); the page says: " + " ".join(words.split())[:700])
    if kind == "list":
        try:
            card = order_card(page, number)
            card.scroll_into_view_if_needed(timeout=5000)
            result["screenshot"] = base64.b64encode(card.screenshot(type="jpeg", quality=70)).decode()
        except Exception:
            result["screenshot"] = ""
    else:
        result["screenshot"] = order_shot(page, number)
        add_order_costs(page, result, number, order)
    return result


def add_order_costs(page, result, number, order):
    """Reads the order's cost summary (COGS/tax) into the result, but only for an order that still needs it
    (need_cost from the server, set while buy_items is empty — mainly manual orders). Makes sure we are on the
    order's own details page first, since the tracking page has no cost summary."""
    if not order.get("need_cost"):
        return
    try:
        if "order-details" not in (page.url or ""):
            page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
            settle(page)
        totals = read_order_totals(page)
        for key, value in totals.items():
            result[key] = value
        if not totals.get("total"):
            sample = order_summary_text(page)
            if sample:
                result["cost_text"] = sample[:380]
    except Exception:
        pass


ORDER_CARDS_JS = r"""
(asin) => {
  const out = [];
  const seen = new Set();
  const cards = document.querySelectorAll(".order-card, .js-order-card, [class*='order-card'], .a-box-group, li.order-card__list");
  cards.forEach((c) => {
    const t = (c.innerText || "");
    const m = t.match(/\b\d{3}-\d{7}-\d{7}\b/);
    if (!m || seen.has(m[0])) return;
    const has = Array.from(c.querySelectorAll("a[href]")).some((a) => (a.getAttribute("href") || "").indexOf(asin) >= 0);
    if (!has) return;
    seen.add(m[0]);
    out.push({ id: m[0], text: t.replace(/\s+/g, " ").slice(0, 400) });
  });
  return out;
}
"""


def find_order_number(page, order):
    """An order that was placed while Amazon's confirmation page never showed its number: look it up in Your Orders
    by the item it bought and the day it was placed, and have DiceDrop link the number. DiceDrop refuses a number
    another order already carries, so a second order for the same item is never mixed up. Returns the number or ''."""
    import datetime
    asin = str(order.get("asin") or "").strip()
    if not asin:
        return ""
    days = []
    try:
        placed = datetime.datetime.fromisoformat(str(order.get("placed_at") or "").replace("Z", "+00:00"))
        for shift in (-1, 0, 1):
            d = placed + datetime.timedelta(days=shift)
            days.append(d.strftime("%B ") + str(d.day) + ", " + str(d.year))
    except Exception:
        days = []
    try:
        page.goto(ACCOUNT_PAGE, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        cards = page.evaluate(ORDER_CARDS_JS, asin) or []
    except Exception as failure:
        log("looking for the order number: " + str(failure)[:160])
        return ""
    log("order " + str(order.get("order_number")) + " has no Amazon number yet: " + str(len(cards)) + " order(s) for its item in Your Orders")
    for card in cards[:5]:
        text = str(card.get("text") or "")
        if days and not any(day in text for day in days):
            continue  # same item, but placed on another day
        try:
            reply = call("/api/worker/v1/orders/" + str(order.get("id")) + "/check", {"link_amazon_order_id": card.get("id")}, timeout=20)
        except Exception as failure:
            log("could not link the order number: " + str(failure)[:160])
            return ""
        if isinstance(reply, dict) and reply.get("linked"):
            log("order " + str(order.get("order_number")) + ": found its Amazon number " + str(card.get("id")))
            return str(card.get("id"))
    return ""


def tracking_job(job):
    label = job.get("account_label") or ""
    orders = job.get("orders") or []
    problem = ""
    def step(text, only=None, reset=False):
        # Where the check is, and what it saw, for the operator. Kept as a short trail on the order (reset starts a
        # fresh trail at the top of a session). Changes nothing about the order itself.
        for one in ([only] if only else orders):
            try:
                call("/api/worker/v1/orders/" + str(one["id"]) + "/check", {"step": text, "reset": reset}, timeout=15)
            except Exception:
                pass

    try:
        current_job["text"] = "checking orders on " + label
        step("VPS picked it up · opening " + label + "'s browser", reset=True)

        def work(page, secrets, stage):
            stage[0] = "signing in on Amazon"
            step("browser open · going to amazon.com and Your Orders like a person")
            # A check now arrives the human way: amazon.com, then Your Orders, mouse moving and scrolling, then
            # click into the order. Slower than a straight deep link, but it does not look like a bot teleporting.
            state, reason = amazon_sign_in(page, label, secrets)
            if state != "signed_in":
                for one in orders:
                    try:
                        step("could not sign in · " + reason[:90], only=one)
                    except Exception:
                        pass
                report(label, session_state=state, error=reason, note="sign-in did not finish")
                raise Stop("Amazon sign-in did not finish. " + reason)
            report(label, session_state="signed_in", error="")
            changes = 0
            for order in orders:
                stage[0] = "checking order " + str(order.get("order_number"))
                step("signed in · opening the order from Your Orders", only=order)
                try:
                    order["_label"] = label
                    look_around(page, 1, 3)  # move the mouse and scroll Your Orders like a person before opening the order
                    if not order.get("amazon_order_id"):
                        # Placed, but Amazon never showed its number: find it in Your Orders first.
                        found_number = find_order_number(page, order)
                        if not found_number:
                            step("its order number is not in Your Orders yet · will look again", only=order)
                            continue
                        order["amazon_order_id"] = found_number
                        step("found its order number in Your Orders · " + found_number, only=order)
                    seen = check_order(page, order)
                    # The picture always goes along; DiceDrop keeps it the first time each milestone is seen.
                    reply = call("/api/worker/v1/orders/" + order["id"] + "/check", seen)
                    log("order " + str(order.get("order_number")) + " on Amazon: " + seen["state"] + (" · " + seen["note"] if seen["note"] else ""))
                    changes += 1 if reply.get("changed") else 0
                    st, note = seen.get("state"), seen.get("note") or ""
                    if seen.get("unseen") or note == "Not found on Amazon":
                        outcome = "could not find the order on Amazon"
                    elif seen.get("missing"):
                        outcome = "the order is no longer in the account"
                    elif st == "cancelled":
                        outcome = "saw the order is cancelled"
                    elif st == "verify" and note == "Human check":
                        outcome = "saw Amazon's \"I am human\" box · handed to you"
                    elif st == "verify" and note == "Verify Account":
                        outcome = "saw Amazon is holding the account"
                    elif st == "verify":
                        outcome = "saw Amazon ask to verify the payment"
                    else:
                        outcome = "read the order: " + str(st) + (" · screenshot saved" if seen.get("screenshot") else (" · no screenshot: " + seen["shot_error"] if seen.get("shot_error") else ""))
                    step(outcome, only=order)
                except Stop:
                    raise
                except Exception as failure:
                    log("could not check order " + str(order.get("order_number")) + ": " + str(failure)[:200])
                    try:
                        step("could not read the order · " + str(failure)[:90], only=order)
                    except Exception:
                        pass
                pause(2.0, 4.0)
            # 0.95.0 — tidy the address book before closing (a few old buyer addresses per visit).
            try:
                stage[0] = "tidying the address book"
                log("address book sweep on " + label + ": " + sweep_address_book(page, label))
            except Stop:
                raise
            except Exception as failure:
                log("address book sweep on " + label + " skipped: " + str(failure)[:160])
            step("session finished · closed the browser")
            return changes

        _, problem, _, _ = run_in_account_browser(
            label, lambda text: None, work, reason="order check",
            summary=lambda r, e: (False, e) if e else (True, "checked " + str(len(orders)) + " order" + ("" if len(orders) == 1 else "s") + " · " + str(r or 0) + " changed"))
    except Exception as failure:
        problem = "The order check could not run: " + str(failure)[:200]
    finally:
        try:
            call("/api/worker/v1/accounts/checked", {"account": label, "error": problem})
        except Exception as failure:
            log("could not record the order check: " + str(failure)[:200])
        ship_log("job", "order check " + label)
        current_job["text"] = ""
        job_lock.release()


# Phrases Amazon shows once a return is finished: the parcel is back and the money is refunded. These are the
# strong, unambiguous ones only — "refund of $X will be issued once we receive it" must NOT count as done.
RETURN_DONE_WORDS = ["refund issued", "refund was issued", "we've issued a refund", "we have issued a refund",
                     "you were refunded", "refunded on", "refund complete", "return received",
                     "we've received your return", "we have received your return", "return complete",
                     "your return is complete", "item received"]


def read_return(page, order):
    """Opens one order's own details page and reads whether its return is finished. Returns
    ("completed" | "in_progress", picture, a short sample of the words seen)."""
    number = order["amazon_order_id"]
    words = ""
    try:
        page.goto(ORDER_DETAILS + number, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        if order_page_ok(page, number):
            words = page_words(page, 7000)
    except Stop:
        raise
    except Exception:
        words = ""
    if not words:
        # The deep link did not show the order; walk Your Orders like a person and read what opens.
        try:
            kind, card_words = open_order(page, number, tries=3, wait=6.0)
            words = (card_words or "") + " " + page_words(page, 7000)
        except Stop:
            raise
        except Exception:
            words = ""
    low = " ".join((words or "").lower().split())
    done = any(phrase in low for phrase in RETURN_DONE_WORDS)
    try:
        shot = picture(page, card_only=False)
    except Exception:
        shot = ""
    return ("completed" if done else "in_progress"), shot, low[:300]


def return_job(job):
    """Looks at each of an account's in-progress returns on Amazon and, when Amazon shows the return received
    or the refund issued, reports it done. DiceDrop then tells DiceOps the order has been returned. This job
    never clicks anything that changes an order; it only reads."""
    label = job.get("account_label") or ""
    orders = job.get("orders") or []
    problem = ""
    try:
        current_job["text"] = "checking returns on " + label

        def work(page, secrets, stage):
            stage[0] = "signing in on Amazon"
            state, reason = amazon_sign_in(page, label, secrets)
            if state != "signed_in":
                report(label, session_state=state, error=reason, note="sign-in did not finish")
                raise Stop("Amazon sign-in did not finish. " + reason)
            report(label, session_state="signed_in", error="")
            done = 0
            for order in orders:
                stage[0] = "checking the return on " + str(order.get("order_number"))
                try:
                    order["_label"] = label
                    look_around(page, 1, 3)
                    rstate, shot, sample = read_return(page, order)
                    reply = call("/api/worker/v1/orders/" + order["id"] + "/return",
                                 {"state": rstate, "screenshot": shot if rstate == "completed" else "", "sample": sample})
                    log("return " + str(order.get("order_number")) + ": " + rstate)
                    done += 1 if reply.get("completed") else 0
                except Stop:
                    raise
                except Exception as failure:
                    log("could not check the return on " + str(order.get("order_number")) + ": " + str(failure)[:200])
                pause(2.0, 4.0)
            return done

        _, problem, _, _ = run_in_account_browser(
            label, lambda text: None, work, reason="return check",
            summary=lambda r, e: (False, e) if e else (True, "checked " + str(len(orders)) + " return" + ("" if len(orders) == 1 else "s") + " · " + str(r or 0) + " completed"))
    except Exception as failure:
        problem = "The return check could not run: " + str(failure)[:200]
    finally:
        ship_log("job", "return check " + label)
        current_job["text"] = ""
        job_lock.release()


WARM_SEARCHES = ["desk lamp", "phone charger", "water bottle", "notebook", "kitchen towels", "led light bulbs", "storage bins", "coffee mug",
                 "running socks", "usb c cable", "dog toys", "throw pillow", "bluetooth speaker", "garden hose", "tool set", "backpack",
                 "wall clock", "shower curtain", "hand soap", "air fryer", "picture frames", "board games", "yoga mat", "office chair"]

# Sections a shopper wanders into besides search results — digital products, Prime Video, deals, departments.
WARM_SECTIONS = [
    ("Today's Deals", "https://www.amazon.com/deals"),
    ("Prime Video", "https://www.amazon.com/gp/video/storefront"),
    ("Best Sellers", "https://www.amazon.com/gp/bestsellers"),
    ("Kindle books", "https://www.amazon.com/Kindle-eBooks/b?node=154606011"),
    ("Amazon devices", "https://www.amazon.com/amazondevices"),
    ("New releases", "https://www.amazon.com/gp/new-releases"),
    ("Digital music", "https://www.amazon.com/music/unlimited"),
]


SEARCH_ENGINES = [
    ("Google", "https://www.google.com/search?q=", "https://www.google.com/"),
    ("Bing", "https://www.bing.com/search?q=", "https://www.bing.com/"),
    ("DuckDuckGo", "https://duckduckgo.com/?q=", "https://duckduckgo.com/"),
    ("YouTube", "https://www.youtube.com/results?search_query=", "https://www.youtube.com/"),
]

# Filled by the arrival helpers each session. Google is the strictest bot gate, so whether it lets the profile
# search without a captcha is a strong "how warm/real does this browser look" signal: 'clean' = warm, 'captcha' = cold.
warm_signal = {}


def search_blocked(page):
    """True when a search engine is showing its own captcha / "unusual traffic" wall rather than results."""
    try:
        u = (page.url or "").lower()
        if "/sorry/" in u or "/errors/" in u or "ipv4check" in u:
            return True
        body = (page.inner_text("body", timeout=3000) or "").lower()
        for sign in ("unusual traffic", "are you a robot", "verify you're human", "verify you are human",
                     "detected unusual", "our systems have detected", "confirm you're not a robot",
                     "before you continue to", "not a robot"):
            if sign in body:
                return True
        if page.locator("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], form#captcha-form").count() > 0:
            return True
    except Exception:
        return False
    return False


def enter_amazon_via_search(page, term):
    """Start the session at a search engine (Google or Bing first) and arrive at Amazon with that engine as the
    referrer — the way a real shopper lands, which avoids Amazon's cold "are you a person" home page. If an engine
    is itself throwing a captcha, move on to the next (Bing, then DuckDuckGo, then YouTube). Returns the engine
    name used, or '' if every engine was blocked (then it lands on Amazon directly)."""
    order = SEARCH_ENGINES[:]
    if random.random() < 0.5:  # start with Google or Bing at random; the rest stay as ordered fallbacks
        order = [order[1], order[0]] + order[2:]
    used, referer = "", ""
    for name, search_url, home in order:
        try:
            page.goto(search_url + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=60000)
            settle(page)
        except Exception:
            continue
        if search_blocked(page):
            continue  # this engine wants a captcha — try the next one
        used, referer = name, home
        try:
            for _ in range(random.randint(1, 3)):  # read the results for a moment like a person
                page.mouse.wheel(0, random.randint(300, 800))
                pause(0.8, 2.2)
        except Exception:
            pass
        # Prefer a real click on an Amazon result (keeps the referrer); else go to Amazon with the referrer set.
        try:
            links = page.locator("a[href*='amazon.com/']:visible")
            if links.count() > 0:
                links.first.evaluate("e => e.removeAttribute('target')")
                links.first.click(timeout=8000)
                page.wait_for_load_state("domcontentloaded", timeout=60000)
                settle(page)
                if "amazon." in (page.url or ""):
                    return used
        except Exception:
            pass
        break
    target = ("https://www.amazon.com/s?k=" + term.replace(" ", "+")) if used else "https://www.amazon.com/"
    try:
        if referer:
            page.goto(target, wait_until="domcontentloaded", timeout=90000, referer=referer)
        else:
            page.goto(target, wait_until="domcontentloaded", timeout=90000)
    except Exception:
        try:
            page.goto("https://www.amazon.com/", wait_until="domcontentloaded", timeout=90000)
        except Exception:
            pass
    return used


def enter_amazon_direct(page, term):
    """Arrive at Amazon directly, the way a returning shopper does — a typed address, a bookmark, or the app. Varies
    the landing (home, deals, best sellers, or straight into a search) so it isn't the bare home page every time."""
    name, url = random.choice([
        ("direct (home)", "https://www.amazon.com/"),
        ("direct (deals)", "https://www.amazon.com/deals"),
        ("direct (best sellers)", "https://www.amazon.com/gp/bestsellers"),
        ("direct (search)", "https://www.amazon.com/s?k=" + term.replace(" ", "+")),
    ])
    try:
        page.goto(url, wait_until="domcontentloaded", timeout=90000)
    except Exception:
        try:
            page.goto("https://www.amazon.com/", wait_until="domcontentloaded", timeout=90000)
        except Exception:
            pass
    return name


def block_heavy_assets(page):
    """During warm-up, block image / media / font downloads so the session spends almost no proxy data on heavy
    binary assets. HTML/CSS/JS still load, so the page renders enough to look like a real visit and record history.
    Primary block is CDP Network.setBlockedURLs (the Multilogin browser honors it; Playwright's page.route often
    does not through a CDP-attached antidetect browser). Playwright route is kept as a backup. Best-effort."""
    patterns = ["*.jpg*", "*.jpeg*", "*.png*", "*.gif*", "*.webp*", "*.avif*", "*.svg*", "*.bmp*", "*.ico*",
                "*.mp4*", "*.webm*", "*.mov*", "*.m4v*", "*.mp3*", "*.m4a*", "*.woff*", "*.woff2*", "*.ttf*", "*.otf*",
                "*.eot*", "*format=jpg*", "*format=png*", "*format=webp*"]
    try:
        cdp = page.context.new_cdp_session(page)
        try:
            cdp.send("Network.enable")
        except Exception:
            pass
        cdp.send("Network.setBlockedURLs", {"urls": patterns})
    except Exception:
        pass
    try:
        def handler(route):
            try:
                if route.request.resource_type in ("image", "media", "font"):
                    return route.abort()
                return route.continue_()
            except Exception:
                try:
                    return route.continue_()
                except Exception:
                    return
        page.route("**/*", handler)
    except Exception:
        pass


def warm_up_browse(page, minutes, signed_in=True, label=""):
    """Browses Amazon the way a shopper does: searches, opens a few products, reads down the page, looks at Your Orders.
    It never adds to the cart and never goes to checkout. With signed_in=False it browses as a guest (no account yet),
    to age a fresh profile and its IP before the Amazon account is created. Returns a short summary."""
    ends = time.time() + minutes * 60
    searched, opened, carted, sections = 0, 0, 0, 0
    block_heavy_assets(page)  # drop images/media/fonts this session to save proxy data

    def act(text):
        # Report what this account is doing right now, for the live activity feed on the warm-up page.
        if label:
            report(label, activity=text)

    def still_welcome(where):
        # Amazon's "are you a person / I am human" page. The worker never answers it: the session ends here and the account is flagged.
        if human_check(page) or visible(page, CAPTCHA):
            raise RobotCheck("Amazon asked whether a person is there (" + where + "). The session stopped at once; nothing was answered.")

    def scroll(times):
        for _ in range(times):
            try:
                if random.random() < 0.6:
                    human_move(page, random.uniform(250, 1000), random.uniform(200, 600))  # the pointer drifts while reading
                page.mouse.wheel(0, random.randint(350, 900))
            except Exception:
                pass
            pause(1.2, 3.5)

    def add_to_cart():
        # A shopper sometimes drops a thing in the cart. Never a buy — it is taken back out before the session ends.
        nonlocal carted
        try:
            button = first_visible(page, "#add-to-cart-button, input[name='submit.add-to-cart']")
            if button is None:
                return
            human_move(page, random.uniform(400, 1100), random.uniform(300, 700))
            pause(0.5, 1.4)
            button.click(timeout=8000)
            settle(page)
            still_welcome("after adding to the cart")
            carted += 1
            # Amazon may offer a warranty/sidesheet ("No thanks" / "Skip"): dismiss it, never confirm anything.
            for sel in ("input[data-action='a-popover-close']", "button[data-action='a-popover-close']",
                        "#attachSiNoCoverage a", "#siNoCoverage-announce", "[aria-label='Close']"):
                skip = first_visible(page, sel)
                if skip is not None:
                    try:
                        skip.click(timeout=3000)
                    except Exception:
                        pass
                    break
            pause(1.0, 2.5)
        except Stop:
            raise
        except Exception:
            pass

    def clear_cart():
        # Empty whatever was dropped in. Only ever presses Delete — never Proceed to checkout.
        if carted <= 0:
            return
        try:
            page.goto("https://www.amazon.com/gp/cart/view.html", wait_until="domcontentloaded", timeout=90000)
            settle(page)
            still_welcome("in the cart")
            scroll(1)
            for _ in range(carted + 3):
                remove = first_visible(page,
                    "input[value='Delete'], [data-feature-id='item-delete-button'] input, "
                    "span[data-action='delete'] input[type='submit'], [aria-label*='Delete'], input[data-action='delete']")
                if remove is None:
                    break
                try:
                    remove.click(timeout=6000)
                    settle(page)
                    pause(0.8, 1.8)
                except Exception:
                    break
        except Stop:
            raise
        except Exception:
            pass

    def browse_section():
        nonlocal sections
        name, url = random.choice(WARM_SECTIONS)
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            still_welcome("in " + name)
            sections += 1
            scroll(random.randint(2, 5))
            pause(1.5, 4.0)
        except Stop:
            raise
        except Exception:
            pass

    # Vary how the session arrives so it isn't the same path every time: about half through a search engine
    # (Google/Bing, falling back to DuckDuckGo/YouTube on a captcha, carrying a real referrer), the rest direct
    # like a returning shopper. About a third of the time, lead with Google to gauge the profile's warmth.
    warm_signal.clear()
    lead_google = random.random() < 0.34
    term = random.choice(WARM_SEARCHES)
    if lead_google or random.random() < 0.55:
        entry = arrive_via_search(page, term, "https://www.amazon.com/", "https://www.amazon.com/s?k=", "amazon.com/", lead_google=lead_google) or "the web"
    else:
        entry = enter_amazon_direct(page, term)
    settle(page)
    still_welcome("after arriving from " + entry)
    act("Opening Amazon" + (" (signed in)" if signed_in else ""))
    scroll(random.randint(1, 3))
    for term in random.sample(WARM_SEARCHES, 4):
        if time.time() > ends:
            break
        act('Searching "' + term + '"')
        box = first_visible(page, "#twotabsearchtextbox, input[name='field-keywords']")
        if box is None:
            page.goto("https://www.amazon.com/s?k=" + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=90000)
        else:
            try:
                box.click(timeout=6000)
                box.fill("")
                box.press_sequentially(term, delay=random.randint(70, 140))
                pause(0.4, 1.0)
                box.press("Enter")
            except Stop:
                raise
            except Exception:
                # Something is covering the search box (a pop-up): go to the results directly instead.
                page.goto("https://www.amazon.com/s?k=" + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=90000)
        settle(page)
        still_welcome("after a search")
        searched += 1
        scroll(random.randint(2, 4))
        for _ in range(random.randint(1, 2)):
            if time.time() > ends:
                break
            try:
                links = page.locator("div[data-component-type='s-search-result'] h2 a, div[data-component-type='s-search-result'] a.a-link-normal.s-no-outline")
                count = min(links.count(), 12)
                if count == 0:
                    break
                link = links.nth(random.randint(0, count - 1))
                address = link.get_attribute("href") or ""
                if not address or "/sspa/" in address:
                    continue
                # Open the product the way a shopper does: move the pointer to its title and click it.
                try:
                    link.evaluate("e => e.removeAttribute('target')")  # keep it in this tab
                    link.click(timeout=8000)
                    page.wait_for_load_state("domcontentloaded", timeout=60000)
                except Stop:
                    raise
                except Exception:
                    page.goto(address if address.startswith("http") else "https://www.amazon.com" + address, wait_until="domcontentloaded", timeout=90000)
                settle(page)
                still_welcome("on a product page")
                opened += 1
                act("Reading a product")
                scroll(random.randint(3, 7))
                pause(2.0, 6.0)
                # Now and then drop it in the cart (taken back out at the end). Never on every product.
                if random.random() < 0.22:
                    act("Adding to cart")
                    add_to_cart()
                page.go_back(wait_until="domcontentloaded", timeout=60000)
                settle(page)
            except Stop:
                raise
            except Exception:
                break
        # Between searches a shopper sometimes drifts into a section (deals, Prime Video, Kindle, …).
        if time.time() < ends and random.random() < 0.5:
            browse_section()
    still_welcome("at the end")
    # Take back out anything that was dropped in the cart — a warm-up account never keeps a cart or buys.
    clear_cart()
    # A signed-in account ends on Your Orders; a guest (no account yet) ends on the home page — hitting Your
    # Orders signed-out would just bounce to the sign-in screen.
    try:
        page.goto(ACCOUNT_PAGE if signed_in else "https://www.amazon.com/", wait_until="domcontentloaded", timeout=90000)
        settle(page)
        scroll(1)
    except Exception:
        pass
    bits = ["browsed " + str(searched) + " search" + ("" if searched == 1 else "es"),
            str(opened) + " product" + ("" if opened == 1 else "s")]
    if sections:
        bits.append(str(sections) + " section" + ("" if sections == 1 else "s"))
    if carted:
        bits.append("added " + str(carted) + " to cart then emptied it")
    return ", ".join(bits)


# ---------------------------------------------------------------- Walmart warm-up (guest browsing)
WALMART_HOME = "https://www.walmart.com/"
WALMART_SEARCH = "https://www.walmart.com/search?q="
WALMART_CART = "https://www.walmart.com/cart"
WALMART_SEARCHES = ["paper towels", "laundry detergent", "bluetooth speaker", "coffee maker", "air fryer",
                    "phone charger", "lego set", "hdmi cable", "throw blanket", "dog treats", "water bottle",
                    "led light bulbs", "backpack", "board games", "kitchen knife set", "shampoo", "desk lamp",
                    "storage bins", "yoga mat", "office chair", "paper plates", "batteries"]
WALMART_SECTIONS = [
    ("Deals", "https://www.walmart.com/shop/deals"),
    ("Flash deals", "https://www.walmart.com/shop/deals/flash-deals"),
    ("Electronics", "https://www.walmart.com/cp/electronics/3944"),
    ("Home", "https://www.walmart.com/cp/home/4044"),
]


def walmart_blocked(page):
    """True when Walmart's PerimeterX 'Robot or human? / Press & Hold' wall is up instead of the store."""
    try:
        u = (page.url or "").lower()
        if "/blocked" in u or "px-captcha" in u:
            return True
        if page.locator("#px-captcha, [id*='px-captcha'], iframe[title*='human']").count() > 0:
            return True
        body = (page.inner_text("body", timeout=3000) or "").lower()
        for sign in ("robot or human", "press & hold", "press and hold", "verify you are a human",
                     "activity from your device", "are you a human"):
            if sign in body:
                return True
    except Exception:
        return False
    return False


def clear_walmart_site_data(page):
    """Clears Walmart's cookies + cached site data for this profile, then reloads the home page fresh.
    PerimeterX keeps its 'Press & Hold' wall up with cookies (_px, _pxvid, pxcts); wiping them and the
    cached data and loading a clean page usually drops the wall — the same trick that works for a person."""
    ok = False
    try:
        cdp = page.context.new_cdp_session(page)
        try:
            cdp.send("Network.clearBrowserCache")
            ok = True
        except Exception:
            pass
        for origin in ("https://www.walmart.com", "https://walmart.com"):
            try:
                cdp.send("Storage.clearDataForOrigin", {"origin": origin, "storageTypes": "all"})
                ok = True
            except Exception:
                pass
        try:
            cdp.detach()
        except Exception:
            pass
    except Exception:
        pass
    # Belt and suspenders: drop Walmart's cookies through Playwright too (guest warm-up, so no login to lose).
    try:
        page.context.clear_cookies(domain="walmart.com")
        ok = True
    except Exception:
        try:
            page.context.clear_cookies()
            ok = True
        except Exception:
            pass
    # Load a clean page so a new, unchallenged session starts instead of the held wall.
    try:
        page.goto(WALMART_HOME, wait_until="domcontentloaded", timeout=90000)
        settle(page)
    except Exception:
        pass
    return ok


def arrive_via_search(page, term, dest_home, dest_search, dest_host, lead_google=False):
    """Generic store-arrival via a search engine (Google/Bing first, falling back to DuckDuckGo/YouTube on a
    captcha), landing on the store with the engine as referrer. Records the Google gauge in warm_signal.
    With lead_google it tries Google first so the gauge is measured. Returns the engine name used, or ''."""
    order = SEARCH_ENGINES[:]
    if lead_google:
        order = sorted(order, key=lambda e: 0 if e[0] == "Google" else 1)
    elif random.random() < 0.5:
        order = [order[1], order[0]] + order[2:]
    used, referer, tried = "", "", {}

    def record():
        g = tried.get("Google")  # False = searched clean, True = captcha'd, None = not tried this session
        warm_signal["google"] = "clean" if g is False else ("captcha" if g is True else warm_signal.get("google"))
        warm_signal["engine"] = used or warm_signal.get("engine", "")

    for name, search_url, home in order:
        try:
            page.goto(search_url + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=60000)
            settle(page)
        except Exception:
            continue
        blocked = search_blocked(page)
        tried[name] = blocked
        if blocked:
            continue
        used, referer = name, home
        try:
            for _ in range(random.randint(1, 3)):
                page.mouse.wheel(0, random.randint(300, 800))
                pause(0.8, 2.2)
        except Exception:
            pass
        try:
            links = page.locator("a[href*='" + dest_host + "']:visible")
            if links.count() > 0:
                links.first.evaluate("e => e.removeAttribute('target')")
                links.first.click(timeout=8000)
                page.wait_for_load_state("domcontentloaded", timeout=60000)
                settle(page)
                if dest_host in (page.url or ""):
                    record()
                    return used
        except Exception:
            pass
        break
    record()
    target = (dest_search + term.replace(" ", "+")) if used else dest_home
    try:
        if referer:
            page.goto(target, wait_until="domcontentloaded", timeout=90000, referer=referer)
        else:
            page.goto(target, wait_until="domcontentloaded", timeout=90000)
    except Exception:
        try:
            page.goto(dest_home, wait_until="domcontentloaded", timeout=90000)
        except Exception:
            pass
    return used


def walmart_warm_up_browse(page, minutes, label=""):
    """Browses Walmart like a shopper (guest): arrives via a search engine or direct, searches, opens products,
    reads down the page, sometimes carts then empties it. Never buys. Stops at once on Walmart's robot wall."""
    ends = time.time() + minutes * 60
    searched, opened, carted, sections = 0, 0, 0, 0
    cleared = {"tries": 0}
    block_heavy_assets(page)  # drop images/media/fonts this session to save proxy data

    def act(text):
        if label:
            report(label, activity=text)

    def check(where):
        if walmart_blocked(page):
            # Known Walmart fix: clear its cookies + cached site data and reload, and the Press & Hold
            # wall sometimes drops. Try that ONCE per session (to save proxy data); if the wall is still up
            # after the single clear, end the session and come back on the next scheduled run.
            if cleared["tries"] < 1:
                cleared["tries"] += 1
                act("Clearing Walmart cache")
                clear_walmart_site_data(page)
                pause(1.5, 3.0)
                if not walmart_blocked(page):
                    return  # recovered — carry on browsing
            raise RobotCheck("Walmart asked whether a person is there (" + where + "). The session stopped at once; nothing was answered.")

    def scroll(times):
        for _ in range(times):
            try:
                if random.random() < 0.6:
                    human_move(page, random.uniform(250, 1000), random.uniform(200, 600))
                page.mouse.wheel(0, random.randint(350, 900))
            except Exception:
                pass
            pause(1.2, 3.5)

    def browse_section():
        nonlocal sections
        name, url = random.choice(WALMART_SECTIONS)
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            check("in " + name)
            sections += 1
            scroll(random.randint(2, 5))
            pause(1.5, 4.0)
        except Stop:
            raise
        except Exception:
            pass

    def clear_cart():
        nonlocal carted
        if carted <= 0:
            return
        try:
            page.goto(WALMART_CART, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            check("in the cart")
            scroll(1)
            for _ in range(carted + 3):
                remove = first_visible(page, "button[aria-label*='Remove'], [data-automation-id='cart-item-remove'], button[link-identifier='itemRemove']")
                if remove is None:
                    break
                try:
                    remove.click(timeout=6000)
                    settle(page)
                    pause(0.8, 1.8)
                except Exception:
                    break
        except Stop:
            raise
        except Exception:
            pass

    # Arrive: ~55% via a search engine, ~45% direct. About a third of the time lead with Google to gauge warmth.
    warm_signal.clear()
    lead_google = random.random() < 0.34
    term = random.choice(WALMART_SEARCHES)
    if lead_google or random.random() < 0.55:
        entry = arrive_via_search(page, term, WALMART_HOME, WALMART_SEARCH, "walmart.com/", lead_google=lead_google) or "the web"
    else:
        name, url = random.choice([("direct (home)", WALMART_HOME), ("direct (deals)", "https://www.walmart.com/shop/deals"),
                                   ("direct (search)", WALMART_SEARCH + term.replace(" ", "+"))])
        entry = name
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=90000)
        except Exception:
            try:
                page.goto(WALMART_HOME, wait_until="domcontentloaded", timeout=90000)
            except Exception:
                pass
    settle(page)
    check("after arriving from " + entry)
    scroll(random.randint(1, 3))

    act("Opening Walmart")
    for term in random.sample(WALMART_SEARCHES, 4):
        if time.time() > ends:
            break
        act('Searching "' + term + '" on Walmart')
        box = first_visible(page, "input[aria-label='Search'], input[name='q'], input[type='search'], #global-search-input")
        if box is None:
            page.goto(WALMART_SEARCH + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=90000)
        else:
            try:
                box.click(timeout=6000)
                box.fill("")
                box.press_sequentially(term, delay=random.randint(70, 140))
                pause(0.4, 1.0)
                box.press("Enter")
            except Stop:
                raise
            except Exception:
                page.goto(WALMART_SEARCH + term.replace(" ", "+"), wait_until="domcontentloaded", timeout=90000)
        settle(page)
        check("after a search")
        searched += 1
        scroll(random.randint(2, 4))
        for _ in range(random.randint(1, 2)):
            if time.time() > ends:
                break
            try:
                links = page.locator("a[href*='/ip/']")
                count = min(links.count(), 12)
                if count == 0:
                    break
                link = links.nth(random.randint(0, count - 1))
                address = link.get_attribute("href") or ""
                try:
                    link.evaluate("e => e.removeAttribute('target')")
                    link.click(timeout=8000)
                    page.wait_for_load_state("domcontentloaded", timeout=60000)
                except Stop:
                    raise
                except Exception:
                    page.goto(address if address.startswith("http") else "https://www.walmart.com" + address, wait_until="domcontentloaded", timeout=90000)
                settle(page)
                check("on a product page")
                opened += 1
                act("Reading a product on Walmart")
                scroll(random.randint(3, 7))
                pause(2.0, 6.0)
                if random.random() < 0.22:
                    try:
                        button = first_visible(page, "button[data-automation-id='add-to-cart-button'], button[aria-label*='Add to cart'], button[data-automation-id='atc']")
                        if button is not None:
                            button.click(timeout=8000)
                            settle(page)
                            check("after adding to the cart")
                            carted += 1
                            pause(1.0, 2.5)
                    except Stop:
                        raise
                    except Exception:
                        pass
                page.go_back(wait_until="domcontentloaded", timeout=60000)
                settle(page)
            except Stop:
                raise
            except Exception:
                break
        if time.time() < ends and random.random() < 0.5:
            browse_section()
    check("at the end")
    clear_cart()
    try:
        page.goto(WALMART_HOME, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        scroll(1)
    except Exception:
        pass
    bits = ["browsed " + str(searched) + " Walmart search" + ("" if searched == 1 else "es"),
            str(opened) + " product" + ("" if opened == 1 else "s")]
    if sections:
        bits.append(str(sections) + " section" + ("" if sections == 1 else "s"))
    if carted:
        bits.append("added " + str(carted) + " to cart then emptied it")
    return ", ".join(bits)


HOMEDEPOT_HOME = "https://www.homedepot.com/"
HOMEDEPOT_SEARCH = "https://www.homedepot.com/s/"
HOMEDEPOT_CART = "https://www.homedepot.com/mycart/home"
# Tool-focused search terms so the profile warms by looking at drills, screwdrivers and the like.
HOMEDEPOT_SEARCHES = ["cordless drill", "screwdriver set", "impact driver", "socket set", "tape measure",
                      "circular saw", "drill bit set", "claw hammer", "wrench set", "work gloves",
                      "utility knife", "stud finder", "torpedo level", "needle nose pliers", "orbital sander",
                      "shop vacuum", "tool box", "led work light", "extension cord", "step ladder",
                      "safety glasses", "ryobi drill", "dewalt impact driver", "milwaukee m18", "ridgid shop vac"]
HOMEDEPOT_SECTIONS = [
    ("Power Tools", "https://www.homedepot.com/b/Tools-Power-Tools/N-5yc1vZc2b0"),
    ("Hand Tools", "https://www.homedepot.com/b/Tools-Hand-Tools/N-5yc1vZc28k"),
    ("Tools", "https://www.homedepot.com/b/Tools/N-5yc1vZc1xy"),
    ("Tool Deals", "https://www.homedepot.com/b/Tools/Special-Buys/N-5yc1vZc1xyZ1z175ff"),
]


def homedepot_blocked(page):
    """True when Home Depot's Akamai bot wall ('Access Denied' / 'Pardon Our Interruption') is up, not the store."""
    try:
        u = (page.url or "").lower()
        if "/blocked" in u or "access-denied" in u:
            return True
        body = (page.inner_text("body", timeout=3000) or "").lower()
        for sign in ("access denied", "pardon our interruption", "reference #", "unusual activity",
                     "verify you are a human", "are you a human", "don't have permission to access"):
            if sign in body:
                return True
    except Exception:
        return False
    return False


def homedepot_warm_up_browse(page, minutes, label=""):
    """Browses Home Depot like a shopper (guest), focused on tools: arrives via a search engine or direct, searches
    for drills/screwdrivers/etc., opens products, reads, sometimes carts then empties. Never buys. Stops on the bot wall."""
    ends = time.time() + minutes * 60
    searched, opened, carted, sections = 0, 0, 0, 0
    block_heavy_assets(page)  # drop images/media/fonts this session to save proxy data

    def act(text):
        if label:
            report(label, activity=text)

    def check(where):
        if homedepot_blocked(page):
            raise RobotCheck("Home Depot asked whether a person is there (" + where + "). The session stopped at once; nothing was answered.")

    def scroll(times):
        for _ in range(times):
            try:
                if random.random() < 0.6:
                    human_move(page, random.uniform(250, 1000), random.uniform(200, 600))
                page.mouse.wheel(0, random.randint(350, 900))
            except Exception:
                pass
            pause(1.2, 3.5)

    def browse_section():
        nonlocal sections
        name, url = random.choice(HOMEDEPOT_SECTIONS)
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            check("in " + name)
            sections += 1
            scroll(random.randint(2, 5))
            pause(1.5, 4.0)
        except Stop:
            raise
        except Exception:
            pass

    def clear_cart():
        nonlocal carted
        if carted <= 0:
            return
        try:
            page.goto(HOMEDEPOT_CART, wait_until="domcontentloaded", timeout=90000)
            settle(page)
            check("in the cart")
            scroll(1)
            for _ in range(carted + 3):
                remove = first_visible(page, "button[aria-label*='Delete' i], button[aria-label*='Remove' i], button:has-text('Delete')")
                if remove is None:
                    break
                try:
                    remove.click(timeout=6000)
                    settle(page)
                    pause(0.8, 1.8)
                except Exception:
                    break
        except Stop:
            raise
        except Exception:
            pass

    # Arrive: ~55% via a search engine, ~45% direct. About a third of the time lead with Google to gauge warmth.
    warm_signal.clear()
    lead_google = random.random() < 0.34
    term = random.choice(HOMEDEPOT_SEARCHES)
    if lead_google or random.random() < 0.55:
        entry = arrive_via_search(page, term, HOMEDEPOT_HOME, HOMEDEPOT_SEARCH, "homedepot.com/", lead_google=lead_google) or "the web"
    else:
        name, url = random.choice([("direct (home)", HOMEDEPOT_HOME), ("direct (tools)", "https://www.homedepot.com/b/Tools/N-5yc1vZc1xy"),
                                   ("direct (search)", HOMEDEPOT_SEARCH + term.replace(" ", "%20"))])
        entry = name
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=90000)
        except Exception:
            try:
                page.goto(HOMEDEPOT_HOME, wait_until="domcontentloaded", timeout=90000)
            except Exception:
                pass
    settle(page)
    check("after arriving from " + entry)
    scroll(random.randint(1, 3))

    act("Opening Home Depot")
    for term in random.sample(HOMEDEPOT_SEARCHES, 4):
        if time.time() > ends:
            break
        act('Searching "' + term + '" on Home Depot')
        box = first_visible(page, "input[type='search'], input[name='q'], #headerSearch, input[aria-label*='Search' i], input[placeholder*='What can we help' i]")
        if box is None:
            page.goto(HOMEDEPOT_SEARCH + term.replace(" ", "%20"), wait_until="domcontentloaded", timeout=90000)
        else:
            try:
                box.click(timeout=6000)
                box.fill("")
                box.press_sequentially(term, delay=random.randint(70, 140))
                pause(0.4, 1.0)
                box.press("Enter")
            except Stop:
                raise
            except Exception:
                page.goto(HOMEDEPOT_SEARCH + term.replace(" ", "%20"), wait_until="domcontentloaded", timeout=90000)
        settle(page)
        check("after a search")
        searched += 1
        scroll(random.randint(2, 4))
        for _ in range(random.randint(1, 2)):
            if time.time() > ends:
                break
            try:
                links = page.locator("a[href*='/p/']")
                count = min(links.count(), 12)
                if count == 0:
                    break
                link = links.nth(random.randint(0, count - 1))
                address = link.get_attribute("href") or ""
                try:
                    link.evaluate("e => e.removeAttribute('target')")
                    link.click(timeout=8000)
                    page.wait_for_load_state("domcontentloaded", timeout=60000)
                except Stop:
                    raise
                except Exception:
                    page.goto(address if address.startswith("http") else "https://www.homedepot.com" + address, wait_until="domcontentloaded", timeout=90000)
                settle(page)
                check("on a product page")
                opened += 1
                act("Reading a tool on Home Depot")
                scroll(random.randint(3, 7))
                pause(2.0, 6.0)
                if random.random() < 0.22:
                    try:
                        button = first_visible(page, "button[aria-label*='Add to Cart' i], button:has-text('Add to Cart')")
                        if button is not None:
                            button.click(timeout=8000)
                            settle(page)
                            check("after adding to the cart")
                            carted += 1
                            pause(1.0, 2.5)
                    except Stop:
                        raise
                    except Exception:
                        pass
                page.go_back(wait_until="domcontentloaded", timeout=60000)
                settle(page)
            except Stop:
                raise
            except Exception:
                break
        if time.time() < ends and random.random() < 0.5:
            browse_section()
    check("at the end")
    clear_cart()
    try:
        page.goto(HOMEDEPOT_HOME, wait_until="domcontentloaded", timeout=90000)
        settle(page)
        scroll(1)
    except Exception:
        pass
    bits = ["browsed " + str(searched) + " Home Depot search" + ("" if searched == 1 else "es"),
            str(opened) + " tool" + ("" if opened == 1 else "s")]
    if sections:
        bits.append(str(sections) + " section" + ("" if sections == 1 else "s"))
    if carted:
        bits.append("added " + str(carted) + " to cart then emptied it")
    return ", ".join(bits)


def warm_up_job(label):
    problem = ""
    is_robot = False
    warm_signal.clear()
    try:
        current_job["text"] = "warming up " + label

        def work(page, secrets, stage):
            site = (secrets.get("supplier") or "amazon").lower()
            # Walmart profiles warm as guests (no Walmart sign-in flow yet) — this ages the profile + IP the same way.
            if site == "walmart":
                stage[0] = "warming up Walmart as a guest"
                return walmart_warm_up_browse(page, random.uniform(3.0, 5.5), label=label)
            if site == "homedepot":
                stage[0] = "warming up Home Depot as a guest"
                return homedepot_warm_up_browse(page, random.uniform(3.0, 5.5), label=label)
            # No Amazon account yet (no saved password): warm the fresh profile as a guest to build cookies and
            # history on the profile + IP before the account is created. No sign-in attempted.
            if not secrets.get("password"):
                stage[0] = "warming up as a guest"
                return warm_up_browse(page, random.uniform(3.0, 5.5), signed_in=False, label=label)
            stage[0] = "signing in on Amazon"
            report(label, activity="Signing in")
            state, reason = amazon_sign_in(page, label, secrets)
            if state != "signed_in":
                report(label, session_state=state, error=reason, note="sign-in did not finish")
                raise Stop("Amazon sign-in did not finish. " + reason)
            report(label, session_state="signed_in", error="")
            stage[0] = "browsing Amazon"
            return warm_up_browse(page, random.uniform(3.0, 5.5), label=label)

        _, problem, _, _ = run_in_account_browser(
            label, lambda text: None, work, reason="warm-up",
            summary=lambda r, e: (False, e) if e else (True, str(r or "browsed")))
        # An identity check during warm-up does NOT park the account. Record it as the error (so you can see it)
        # and let it try again on its normal retry — a later visit from a fresh IP usually clears on its own.
        is_robot = bool(problem) and "whether a person is there" in problem
        log("warm-up for " + label + " finished" + (": " + problem if problem else ""))
    except Exception as failure:
        problem = "The warm-up could not run: " + str(failure)[:200]
    finally:
        try:
            call("/api/worker/v1/accounts/warmed", {"account": label, "error": ("Identity check." if is_robot else problem), "google": warm_signal.get("google")})
        except Exception as failure:
            log("could not record the warm-up: " + str(failure)[:200])
        current_job["text"] = ""
        job_lock.release()


# ---------------------------------------------------------------- live browser (an account's browser, used by hand)
#
# "Open browser" in DiceDrop opens the account's own Kameleo browser on its own proxy and shows it live in a
# browser tab: a picture of the page that refreshes several times a second, with every click, scroll and key
# passed through. It is the same browser the worker later orders from. The view is reached over an encrypted
# tunnel at an address only that session knows. While it is open the worker leaves the account alone.

LIVE_IDLE_MINUTES = 30
LIVE_MAX_MINUTES = 120

VIEWER_HTML = r"""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>DiceDrop live browser · __LABEL__</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0f1115;color:#e6e8ee;font:14px/1.3 system-ui,sans-serif}
#bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px;background:#171a21;border-bottom:1px solid #2a2f3a;position:sticky;top:0;z-index:2}
#bar b{margin-right:4px}button,select,input{font:inherit;color:#e6e8ee;background:#222734;border:1px solid #343b4a;border-radius:6px;padding:6px 10px;min-height:34px}
button{cursor:pointer}button:hover{background:#2b3242}#url{flex:1;min-width:180px}#txt{width:180px}
#done{border-color:#b33;color:#f88}#wrap{padding:8px;text-align:center}
#view{max-width:100%;outline:2px solid #2a2f3a;cursor:default;touch-action:none;user-select:none;-webkit-user-drag:none}
#view.on{outline-color:#4ade80}#note{padding:4px 8px;color:#9aa3b5;font-size:12px}
</style></head><body>
<div id="bar"><b>__LABEL__</b>
<button id="back" title="Back">&#8592;</button><button id="reload" title="Reload">&#8635;</button>
<input id="url" placeholder="address" autocomplete="off" spellcheck="false"><button id="go">Go</button>
<select id="tabs" title="Tabs"></select>
<button data-s="email">Type email</button><button data-s="password">Type password</button><button data-s="code">Type 2-step code</button>
<input id="txt" placeholder="text to type or paste" autocomplete="off"><button id="send">Type it</button>
<button id="done">Done · close browser</button></div>
<div id="note">Click the page once (green outline), then use it like a normal browser. Clicks, scrolling and typing go to the account's browser on the VPS.</div>
<div id="wrap"><img id="view" tabindex="0" alt="loading the browser..."></div>
<script>
const view=document.getElementById('view'),note=document.getElementById('note'),url=document.getElementById('url'),tabs=document.getElementById('tabs');
let seq=0,pending=[],sending=false,over=false,lastMove=0,lastWheel=0,oldSrc='';
function push(e){pending.push(e);flush()}
async function flush(){if(sending||!pending.length)return;sending=true;const batch=pending;pending=[];
  try{await fetch('input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({events:batch})})}catch(x){}
  sending=false;if(pending.length)flush()}
function at(ev){const r=view.getBoundingClientRect();return{x:Math.min(1,Math.max(0,(ev.clientX-r.left)/r.width)),y:Math.min(1,Math.max(0,(ev.clientY-r.top)/r.height))}}
const BTN=['left','middle','right'];
view.addEventListener('mousedown',e=>{e.preventDefault();view.focus();push({t:'down',b:BTN[e.button]||'left',...at(e)})});
window.addEventListener('mouseup',e=>{if(document.activeElement===view)push({t:'up',b:BTN[e.button]||'left',...at(e)})});
view.addEventListener('mousemove',e=>{const n=Date.now();if(n-lastMove<70)return;lastMove=n;push({t:'move',...at(e)})});
view.addEventListener('contextmenu',e=>e.preventDefault());
view.addEventListener('wheel',e=>{e.preventDefault();const n=Date.now();if(n-lastWheel<50)return;lastWheel=n;push({t:'wheel',dx:e.deltaX,dy:e.deltaY,...at(e)})},{passive:false});
view.addEventListener('focus',()=>view.classList.add('on'));view.addEventListener('blur',()=>view.classList.remove('on'));
view.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v')return;e.preventDefault();push({t:'key',a:'down',k:e.key})});
view.addEventListener('keyup',e=>{e.preventDefault();push({t:'key',a:'up',k:e.key})});
view.addEventListener('paste',e=>{e.preventDefault();const t=(e.clipboardData||window.clipboardData).getData('text');if(t)push({t:'text',v:t,paste:true})});
let touch=null;
view.addEventListener('touchstart',e=>{const p=e.touches[0];touch={x:p.clientX,y:p.clientY,moved:false};e.preventDefault()},{passive:false});
view.addEventListener('touchmove',e=>{const p=e.touches[0];if(!touch)return;const dy=touch.y-p.clientY,dx=touch.x-p.clientX;if(Math.abs(dy)+Math.abs(dx)>6){touch.moved=true;push({t:'wheel',dx:dx,dy:dy,...at(p)});touch.x=p.clientX;touch.y=p.clientY}e.preventDefault()},{passive:false});
view.addEventListener('touchend',e=>{if(touch&&!touch.moved){const p={clientX:touch.x,clientY:touch.y};push({t:'down',b:'left',...at(p)});push({t:'up',b:'left',...at(p)})}touch=null;e.preventDefault()},{passive:false});
document.getElementById('back').onclick=()=>push({t:'back'});document.getElementById('reload').onclick=()=>push({t:'reload'});
function go(){let u=url.value.trim();if(!u)return;if(!/^https?:\/\//i.test(u))u='https://'+u;push({t:'nav',v:u});view.focus()}
document.getElementById('go').onclick=go;url.addEventListener('keydown',e=>{if(e.key==='Enter')go()});
tabs.onchange=()=>push({t:'tab',i:Number(tabs.value)});
document.querySelectorAll('[data-s]').forEach(b=>b.onclick=()=>{push({t:'secret',v:b.dataset.s});view.focus()});
const txt=document.getElementById('txt');function sendText(){if(txt.value){push({t:'text',v:txt.value});txt.value='';view.focus()}}
document.getElementById('send').onclick=sendText;txt.addEventListener('keydown',e=>{if(e.key==='Enter')sendText()});
document.getElementById('done').onclick=()=>{if(confirm('Close this browser? The account stays signed in on the VPS.')){push({t:'close'});over=true;note.textContent='Closed. You can close this tab.'}};
async function loop(){while(!over){try{const r=await fetch('frame?since='+seq,{cache:'no-store'});
  if(r.status===410){over=true;note.textContent='This browser has been closed. You can close this tab.';break}
  if(r.status===200){seq=Number(r.headers.get('X-Seq'))||seq;let info={};try{info=JSON.parse(decodeURIComponent(r.headers.get('X-Info')||'%7B%7D'))}catch(x){}
    const src=URL.createObjectURL(await r.blob());view.src=src;if(oldSrc)URL.revokeObjectURL(oldSrc);oldSrc=src;
    if(document.activeElement!==url)url.value=info.url||'';document.title=(info.title||'')+' · __LABEL__';
    const want=(info.tabs||[]).map((t,i)=>i+'|'+t).join('\n');if(tabs.dataset.k!==want){tabs.dataset.k=want;tabs.innerHTML='';(info.tabs||[]).forEach((t,i)=>{const o=document.createElement('option');o.value=i;o.textContent='Tab '+(i+1)+': '+t;tabs.appendChild(o)})}
    tabs.value=String(info.tab||0);if(info.note)note.textContent=info.note}
  }catch(x){await new Promise(s=>setTimeout(s,800))}}}
loop();
</script></body></html>"""


class LiveView:
    """What the viewer page and the browser session share: the newest picture, and the clicks and keys waiting to be played."""

    def __init__(self, token, label):
        import queue

        self.token, self.label = token, label
        self.frame, self.seq = b"", 0
        self.cond = threading.Condition()
        self.events = queue.Queue()
        self.info = {"url": "", "title": "", "tabs": [], "tab": 0, "note": ""}
        self.closed = False
        self.last_input = time.time()

    def set_frame(self, data):
        with self.cond:
            self.frame = data
            self.seq += 1
            self.cond.notify_all()

    def close(self):
        with self.cond:
            self.closed = True
            self.cond.notify_all()


def live_handler(view):
    import http.server
    import urllib.parse

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def plain(self, status, body=b"", kind="text/plain", extra=None):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Robots-Tag", "noindex")
            for name, value in (extra or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if body:
                self.wfile.write(body)

        def rest(self):
            path = urllib.parse.urlparse(self.path)
            prefix = "/" + view.token
            if path.path != prefix and not path.path.startswith(prefix + "/"):
                return None, {}
            return path.path[len(prefix):], urllib.parse.parse_qs(path.query)

        def do_GET(self):
            rest, query = self.rest()
            if rest is None:
                return self.plain(404, b"not found")
            if rest == "":
                return self.plain(302, extra={"Location": "/" + view.token + "/"})
            if rest == "/":
                return self.plain(200, VIEWER_HTML.replace("__LABEL__", view.label).encode(), "text/html; charset=utf-8")
            if rest == "/frame":
                try:
                    since = int((query.get("since") or ["0"])[0])
                except ValueError:
                    since = 0
                with view.cond:
                    if view.seq <= since and not view.closed:
                        view.cond.wait(timeout=8)
                    if view.closed:
                        return self.plain(410, b"closed")
                    if view.seq <= since or not view.frame:
                        return self.plain(204)
                    data, seq, info = view.frame, view.seq, dict(view.info)
                return self.plain(200, data, "image/jpeg", {"X-Seq": str(seq), "X-Info": urllib.parse.quote(json.dumps(info)[:1800])})
            return self.plain(404, b"not found")

        def do_POST(self):
            rest, _ = self.rest()
            if rest != "/input":
                return self.plain(404, b"not found")
            try:
                size = min(int(self.headers.get("Content-Length") or 0), 200000)
                body = json.loads(self.rfile.read(size).decode() or "{}")
                for event in (body.get("events") or [])[:200]:
                    if isinstance(event, dict):
                        view.events.put(event)
                view.last_input = time.time()
            except Exception:
                return self.plain(400, b"bad request")
            return self.plain(204)

    return Handler


def ensure_tunnel_tool():
    """The small program that gives the live view an encrypted public address. Downloaded once."""
    import shutil

    path = os.path.join(LIB, "cloudflared")
    if os.path.exists(path) and os.path.getsize(path) > 5000000:
        return path
    os.makedirs(LIB, exist_ok=True)
    log("downloading the secure tunnel tool (one time)")
    request = urllib.request.Request("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", headers={"User-Agent": AGENT})
    with urllib.request.urlopen(request, timeout=240) as response, open(path + ".part", "wb") as out:
        shutil.copyfileobj(response, out)
    os.replace(path + ".part", path)
    os.chmod(path, 0o755)
    return path


def open_tunnel(port):
    """Returns (process, https address). The address is random and only reaches this one live view."""
    import re

    with install_guard:
        tool = ensure_tunnel_tool()
    process = subprocess.Popen([tool, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:" + str(port)],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    found, tail = [""], []

    def read():
        for line in process.stdout:
            tail.append(line.strip()[:200])
            del tail[:-6]
            match = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
            if match and not found[0] and "//api." not in match.group(0):
                found[0] = match.group(0)

    threading.Thread(target=read, daemon=True).start()
    for _ in range(90):
        if found[0]:
            time.sleep(4)  # the address needs a few seconds before it answers
            return process, found[0]
        if process.poll() is not None:
            break
        time.sleep(0.5)
    try:
        process.terminate()
    except Exception:
        pass
    raise Stop("The secure tunnel for the live view did not start. " + " | ".join(tail)[:400])


LIVE_KEYS = {" ": "Space", "Esc": "Escape", "Del": "Delete", "Left": "ArrowLeft", "Right": "ArrowRight", "Up": "ArrowUp", "Down": "ArrowDown", "OS": "Meta"}
LIVE_IGNORED_KEYS = ("Unidentified", "Dead", "Process", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "ContextMenu")


def live_session(page, secrets, label, view, announce, until=None, idle_minutes=None, max_minutes=None):
    """Runs on the thread that owns the browser: plays the waiting clicks and keys, then takes a new picture, over and over."""
    context = page.context
    current, known = page, len(context.pages)
    size, sized_at, last_shot, started = (1280, 720), 0.0, b"", time.time()
    held = set()

    def play(event):
        nonlocal current
        kind = event.get("t")
        x, y = float(event.get("x") or 0) * size[0], float(event.get("y") or 0) * size[1]
        if kind == "move":
            current.mouse.move(x, y)
        elif kind == "down":
            current.mouse.move(x, y)
            current.mouse.down(button=event.get("b") if event.get("b") in ("left", "middle", "right") else "left")
        elif kind == "up":
            current.mouse.up(button=event.get("b") if event.get("b") in ("left", "middle", "right") else "left")
        elif kind == "wheel":
            current.mouse.move(x, y)
            current.mouse.wheel(max(-1500, min(1500, float(event.get("dx") or 0))), max(-1500, min(1500, float(event.get("dy") or 0))))
        elif kind == "key":
            key = str(event.get("k") or "")
            key = LIVE_KEYS.get(key, key)
            if not key or key in LIVE_IGNORED_KEYS:
                return
            if event.get("a") == "down":
                try:
                    current.keyboard.down(key)
                    held.add(key)
                except Exception:
                    if len(key) == 1:
                        current.keyboard.insert_text(key)
            elif key in held:
                held.discard(key)
                current.keyboard.up(key)
        elif kind == "text":
            text = str(event.get("v") or "")[:4000]
            if event.get("paste"):
                current.keyboard.insert_text(text)
            else:
                current.keyboard.type(text, delay=random.randint(45, 90))
        elif kind == "secret":
            name = event.get("v")
            if name == "email":
                current.keyboard.type(secrets.get("login_email") or "", delay=random.randint(60, 110))
            elif name == "password":
                current.keyboard.type(secrets.get("password") or "", delay=random.randint(60, 110))
            elif name == "code":
                if not secrets.get("totp_enabled"):
                    view.info["note"] = "No 2-step key is saved for this account."
                    return
                code = call("/api/worker/v1/totp", {"account": label})
                current.keyboard.type(str(code.get("code") or ""), delay=random.randint(60, 110))
        elif kind == "nav":
            target = str(event.get("v") or "")
            if target.lower().startswith(("http://", "https://")):
                current.goto(target, wait_until="commit", timeout=60000)
        elif kind == "back":
            current.go_back(wait_until="commit", timeout=30000)
        elif kind == "reload":
            current.reload(wait_until="commit", timeout=60000)
        elif kind == "tab":
            pages = [p for p in context.pages if not p.is_closed()]
            index = int(event.get("i") or 0)
            if 0 <= index < len(pages):
                current = pages[index]
                current.bring_to_front()
        elif kind == "close":
            view.close()

    announce()
    info_at = 0.0
    until_at = time.time()
    while not view.closed:
        now = time.time()
        batch = []
        if now - view.last_input > (idle_minutes or LIVE_IDLE_MINUTES) * 60 or now - started > (max_minutes or LIVE_MAX_MINUTES) * 60:
            break
        if until is not None and now - until_at > 1.5:
            # The worker opened this view because Amazon asked for a person: it ends by itself once that is answered.
            until_at = now
            try:
                if until():
                    break
            except Stop:
                raise
            except Exception:
                pass
        try:
            pages = [p for p in context.pages if not p.is_closed()]
            if not pages:
                pages = [context.new_page()]
            if len(pages) > known or current.is_closed() or current not in pages:
                current = pages[-1]  # a link opened a new tab, or the tab in view was closed
                info_at = 0.0
            known = len(pages)
            # Clicks and keys first, in the order they were made. A run of mouse moves only needs its last one.
            while len(batch) < 80:
                try:
                    batch.append(view.events.get_nowait())
                except Exception:
                    break
            for index, event in enumerate(batch):
                if event.get("t") == "move" and index + 1 < len(batch) and batch[index + 1].get("t") == "move":
                    continue
                try:
                    play(event)
                except Stop:
                    raise
                except Exception as failure:
                    view.info["note"] = "That did not go through: " + str(failure).split("\n")[0][:120]
            if now - sized_at > 2:
                sized_at = now
                try:
                    width, height = current.evaluate("[window.innerWidth, window.innerHeight]")
                    if width and height:
                        size = (width, height)
                except Exception:
                    pass
            if now - info_at > 1:
                info_at = now
                before = json.dumps(view.info, sort_keys=True)
                try:
                    view.info.update({"url": current.url[:300], "title": current.title()[:80], "tab": pages.index(current),
                                      "tabs": [(p.url.split("//")[-1][:40] or "new tab") for p in pages]})
                except Exception:
                    pass
                if json.dumps(view.info, sort_keys=True) != before:
                    last_shot = b""  # the address or the tabs changed: send the picture again so the viewer shows them
            shot = current.screenshot(type="jpeg", quality=60, timeout=8000)
            if shot != last_shot:
                last_shot = shot
                view.set_frame(shot)
        except Stop:
            raise
        except Exception:
            time.sleep(0.3)
        time.sleep(0.04 if batch else 0.12)
    for key in list(held):
        try:
            current.keyboard.up(key)
        except Exception:
            pass
    return int((time.time() - started) / 60)


def human_check(page):
    """A REAL Amazon "prove you are a person" checkpoint — identified by the checkpoint URL or an actual
    challenge element on the page (checkbox / captcha), never by loose page text. Matching on text alone
    (e.g. the phrase "I am human" appearing anywhere) falsely flagged ordinary signed-in pages."""
    try:
        address = page.url.lower()
        if "/checkpoint" in address or "/errors/validatecaptcha" in address or "/ap/cvf" in address:
            return True
        # A genuine challenge element on the page.
        if visible(page, "input#continueCheck, input[name='continueCheck'], form[action*='checkpoint'] input[type='checkbox'], #checkpoint input[type='checkbox'], #captchacharacters, form[action*='validateCaptcha'] input, iframe[src*='captcha']"):
            return True
        # Exact checkpoint instruction as a last resort — but never on a clearly signed-in page.
        words = page_words(page, 400).lower()
        if "check the box to continue" in words and "your orders" not in words and "hello, " not in words:
            return True
        return False
    except Exception:
        return False


def pass_human_checkbox(page):
    """Amazon's "Check the box to continue. I am human" page is sometimes just a single checkbox
    (input#continueCheck) with a Continue button — not a character/image CAPTCHA. Tick it and continue.
    Returns True only when we end up off the checkpoint. Never touches a real CAPTCHA (character entry
    or picture puzzle); those are still handed to a person."""
    try:
        words = page_words(page, 500).lower()
    except Exception:
        words = ""
    if "enter the characters" in words or "type the characters" in words or "characters you see" in words:
        return False
    box = first_visible(page, "input#continueCheck")
    if box is None:
        box = first_visible(page, "input[name='continueCheck']")
    if box is None:
        box = first_visible(page, "form[action*='checkpoint'] input[type='checkbox']")
    if box is None:
        box = first_visible(page, "#checkpoint input[type='checkbox']")
    if box is None:
        return False
    try:
        if not box.is_checked():
            box.check(timeout=4000)
    except Exception:
        try:
            box.click(timeout=4000)
        except Exception:
            pass
    settle(page)
    # Most reliable: tick the box and submit its own form directly. This checkpoint's continue button often
    # has no label (so finding it is unreliable), but submitting the checkbox's form always works.
    submitted = False
    try:
        submitted = bool(page.evaluate(
            "() => { const c = document.querySelector("
            "'input#continueCheck, input[name=\"continueCheck\"], "
            "form[action*=\"checkpoint\"] input[type=\"checkbox\"], #checkpoint input[type=\"checkbox\"]');"
            " if (!c) return false; c.checked = true;"
            " c.dispatchEvent(new Event('change', {bubbles:true}));"
            " const f = c.form || c.closest('form'); if (!f) return false;"
            " if (f.requestSubmit) f.requestSubmit(); else f.submit(); return true; }"))
    except Exception:
        submitted = False
    if submitted:
        settle(page)
    else:
        # Fallback: a labeled submit / continue button.
        if not safe_click(page, ["form[action*='checkpoint'] input[type='submit']", "#checkpoint input[type='submit']",
                                 "input[type='submit'][aria-labelledby*='continue']", "button[type='submit']"]):
            click_text(page, ["Continue", "Continue shopping", "Submit"])
        settle(page)
    try:
        addr = (page.url or "").lower()
    except Exception:
        addr = ""
    return "/checkpoint" not in addr and "/validatecaptcha" not in addr and not human_check(page)


def needs_person(page, label, why, until, minutes=20):
    """Amazon is asking for a person. The worker keeps this same browser open, shows it live to the operator
    (the account shows "Go to live browser" in DiceDrop), and waits until the person has answered or the time is up.
    Returns True when `until()` came true."""
    import http.server

    answered = [False]

    def done():
        if until():
            answered[0] = True
        return answered[0]

    def tell(**fields):
        try:
            return call("/api/worker/v1/accounts/browser", dict(fields, account=label))
        except Exception as failure:
            log("could not report the hand-over for " + label + ": " + str(failure)[:160])
            return {}

    view = LiveView(os.urandom(18).hex(), label)
    view.info["note"] = why
    server, tunnel = None, None
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), live_handler(view))
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        tunnel, address = open_tunnel(server.server_address[1])
        note = current_job.get("progress")

        def watch_for_close():
            while not view.closed:
                if tell(state="open").get("close"):
                    view.close()
                    return
                time.sleep(10)

        def announce():
            tell(state="needs_you", url=address + "/" + view.token + "/", note="NEEDS YOU · " + why)
            log("needs a person on " + label + ": " + why + " (live view open for " + str(minutes) + " minutes)")
            if note:
                try:
                    note(note="NEEDS YOU · " + why + " · Accounts > " + label + " > Go to live browser")
                except Exception:
                    pass
            threading.Thread(target=watch_for_close, daemon=True).start()

        live_session(page, {}, label, view, announce, until=done, idle_minutes=minutes, max_minutes=minutes)
    except Stop as failure:
        log("hand-over for " + label + " could not be offered: " + str(failure)[:200])
    finally:
        view.close()
        for closer in (lambda: server and server.shutdown(), lambda: tunnel and tunnel.terminate()):
            try:
                closer()
            except Exception:
                pass
        tell(state="closed", note="answered by hand" if answered[0] else "nobody answered in time")
    log("hand-over for " + label + (": answered" if answered[0] else ": not answered"))
    return answered[0]


def live_browser_job(label):
    """Opens one account's browser for the operator to use by hand, and keeps it open until they are done."""
    import http.server

    outcome = ""
    tunnel, server = None, None

    def tell(**fields):
        try:
            return call("/api/worker/v1/accounts/browser", dict(fields, account=label))
        except Exception as failure:
            log("could not report on the live browser for " + label + ": " + str(failure)[:160])
            return {}

    try:
        current_job["text"] = "live browser " + label
        tell(state="opening", note="opening the browser")

        def work(page, secrets, stage):
            nonlocal tunnel, server
            stage[0] = "opening the live view"
            view = LiveView(os.urandom(18).hex(), label)
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), live_handler(view))
            server.daemon_threads = True
            threading.Thread(target=server.serve_forever, daemon=True).start()
            tell(state="opening", note="starting the secure connection")
            tunnel, address = open_tunnel(server.server_address[1])

            def watch_for_close():
                # The operator can also close it from DiceDrop. Asked every 10 seconds, which also says "still open".
                while not view.closed:
                    if tell(state="open").get("close"):
                        view.close()
                        return
                    time.sleep(10)

            def announce():
                tell(state="open", url=address + "/" + view.token + "/", note="open")
                log("live browser for " + label + " is open")
                threading.Thread(target=watch_for_close, daemon=True).start()

            stage[0] = "showing the browser"
            try:
                page.goto("https://www.amazon.com/", wait_until="commit", timeout=60000)
            except Exception:
                pass
            try:
                minutes = live_session(page, secrets, label, view, announce)
            finally:
                view.close()
            return "used by hand for " + str(minutes) + " minute" + ("" if minutes == 1 else "s")

        result, problem, _, _ = run_in_account_browser(
            label, lambda text: tell(state="opening", note=text), work, reason="manual browser",
            summary=lambda r, e: (False, e) if e else (True, str(r or "used by hand")))
        outcome = problem or str(result or "closed")
        log("live browser for " + label + " closed" + (": " + problem if problem else ""))
    except Exception as failure:
        outcome = "The live browser could not open: " + str(failure)[:200]
    finally:
        for closer in (lambda: server and server.shutdown(), lambda: tunnel and tunnel.terminate()):
            try:
                closer()
            except Exception:
                pass
        tell(state="closed", note=outcome)
        ship_log("job", "live browser " + label)
        current_job["text"] = ""
        job_lock.release()


def read_totals(page):
    import re

    text = ""
    for selector in ["#subtotals-marketplace-table", "#subtotals", "[data-testid='order-summary']", "#spc-order-summary", "#checkout-order-summary"]:
        try:
            if page.locator(selector).count() > 0:
                text = " ".join(page.locator(selector).first.inner_text(timeout=4000).split())
                if text:
                    break
        except Exception:
            continue
    totals = {"raw": text[:400]}

    def money(pattern):
        match = re.search(pattern + r"[^$]*\$\s*([0-9,]+\.[0-9]{2})", text, re.I)
        return float(match.group(1).replace(",", "")) if match else None

    totals["items"] = money(r"items?(?:\s*\(\d+\))?:?")
    totals["shipping"] = money(r"shipping(?: & handling)?:?")
    totals["tax"] = money(r"(?<!before )(?:estimated )?tax(?: to be collected)?:?")
    totals["total"] = money(r"order total:?")
    totals["gift_card"] = money(r"gift card:?")
    return totals


def cart_only_job(job):
    order_id = job["id"]
    label = job.get("account_label") or ""

    def progress(**fields):
        try:
            resp = call("/api/worker/v1/orders/" + order_id + "/progress", fields)
            # The server returns the order's live cancel flag on every mid-run ping. When the operator
            # presses Cancel in DiceOps, the next ping sees it and the run aborts before placing.
            if isinstance(resp, dict) and resp.get("cancel") and not fields.get("done"):
                current_job["cancel"] = True
        except Exception as failure:
            log("could not report on order " + job.get("order_number", "") + ": " + str(failure))

    def stop_if_cancelled(where):
        # Operator pressed Cancel in DiceOps. Abort the run now — safe at any point up to the buy click.
        if current_job.get("cancel"):
            raise Stop("Cancelled by the operator — stopped before placing (" + where + "). Nothing was ordered.")

    def trail(text):
        # A plain-English line on the order's "?" session trail — what the worker saw and why, without
        # changing the order's status. Used for the identity/verify decision so the reason isn't invisible.
        try:
            call("/api/worker/v1/orders/" + order_id + "/check", {"step": text})
        except Exception:
            pass

    try:
        current_job["text"] = "cart run " + job.get("order_number", "")
        current_job["progress"] = progress
        current_job["whole_page"] = True
        current_job["place_clicked"] = False
        current_job["cancel"] = False
        current_job["duplicate_confirmed"] = False
        current_job["recorded_done"] = False
        current_job["placed_id"] = ""
        current_job["thankyou_estimate"] = ""
        current_job["shot"] = ""
        progress(note="getting ready")
        order = call("/api/worker/v1/orders/" + order_id + "/details", {})
        ship = order["ship_to"]

        def work(page, secrets, stage):
            # Let the watchdog grab one picture of this page if the run wedges past the hard time limit.
            def _stuck_shot(p=page):
                try:
                    img = base64.b64encode(p.screenshot(type="jpeg", quality=45, full_page=False)).decode()
                except Exception:
                    img = ""
                if img:
                    progress(note="stuck — watchdog snapshot", screenshot=img)
            register_job_shotter(_stuck_shot)
            stage[0] = "signing in on Amazon"
            progress(note="signing in")
            state, reason = amazon_sign_in(page, label, secrets)
            if state != "signed_in":
                report(label, session_state=state, error=reason, note="sign-in did not finish")
                raise Stop("Amazon sign-in did not finish. " + reason)
            report(label, session_state="signed_in", error="", note="signed in")
            stage[0] = "clearing the cart"
            progress(note="clearing the cart")
            clear_cart(page, label, secrets)
            stage[0] = "adding the item to the cart"
            progress(note="adding the item to the cart")
            stop_if_cancelled("adding to cart")
            add_to_cart(page, order)
            stage[0] = "opening checkout"
            progress(note="opening checkout")
            nav(page, CART_PAGE)
            settle(page)
            # A plain "Check the box to continue" checkpoint can sit over the cart; tick it and go on.
            if human_check(page) and pass_human_checkbox(page):
                settle(page)
            if not safe_click(page, ["input[name='proceedToRetailCheckout']", "#sc-buy-box-ptc-button input"]):
                # The checkout button may be missing because that checkpoint is covering the cart: pass it and retry once.
                if human_check(page) and pass_human_checkbox(page):
                    settle(page)
                    nav(page, CART_PAGE)
                    settle(page)
                if not safe_click(page, ["input[name='proceedToRetailCheckout']", "#sc-buy-box-ptc-button input"]):
                    raise Stop("The cart is empty or the checkout button is missing." + describe(page))
            settle(page)
            pass_sign_in_wall(page, label, secrets)
            settle(page)
            # Amazon sometimes puts a page in between the cart and checkout. Step through up to five of them.
            for _ in range(5):
                # A "check the box to continue" checkpoint can appear between the cart and checkout: tick it and go on.
                if human_check(page) and pass_human_checkbox(page):
                    settle(page)
                    continue
                # The Prime upsell lives at /checkout/p/.../pip, which otherwise looks like the checkout
                # URL — decline it first so it isn't mistaken for the real checkout page below.
                if decline_prime(page):
                    progress(note="declined the Prime offer")
                    settle(page)
                    continue
                if ("/checkout/p/" in page.url and "/pip" not in page.url) or wait_for_checkout(page, 4):
                    break
                if click_text(page, ["Continue to checkout", "Continue to Checkout"]):
                    progress(note="continuing to checkout")
                    settle(page)
                    pass_sign_in_wall(page, label, secrets)
                    settle(page)
                elif safe_click(page, ["#prime-declineCTA", "a#prime-declineCTA", "input[name='prime-interstitial-decline']"]) or click_text(page, ["No thanks", "No Thanks"]):
                    settle(page)
                else:
                    break
            stage[0] = "waiting for the checkout page"
            wait_for_checkout(page)
            stage[0] = "adding the buyer's address at checkout"
            progress(note="adding the buyer's address")
            stop_if_cancelled("checkout")
            add_address_at_checkout(page, ship)
            # A $35+ order ships free on the slower speed, but checkout can default to a paid faster
            # speed (notably on non-Prime accounts). Switch to the free delivery option to avoid the fee.
            if select_free_shipping(page) == "picked-free":
                log("selected free shipping at checkout")
                progress(note="selected free shipping")
                settle(page)
            stage[0] = "adding the gift message"
            progress(note="adding the gift message")
            gift_note = add_gift(page, order.get("gift"))
            stage[0] = "selecting the gift card as payment"
            progress(note="selecting the gift card as payment")
            try:
                pay_note = ensure_gift_card_selected(page, label)
            except Exception as pay_failure:
                pay_note = "gift-card step error: " + str(pay_failure)[:120]
            log("payment for " + label + ": " + str(pay_note))
            trail("Payment step: " + str(pay_note))
            stage[0] = "reading the totals"
            try:
                page.evaluate("window.scrollTo(0, 0)")
            except Exception:
                pass
            pause()
            totals = read_totals(page)
            totals["gift"] = gift_note
            if order.get("run_kind") == "place_order":
                if totals.get("total") is None:
                    raise Stop("Could not read the order total at checkout, so the order was not placed." + describe(page))
                # GC-only: the gift card must cover the entire order. If any amount would be charged to a
                # card, do NOT place — keep the loaded balance and let DiceDrop re-allocate. A card is never
                # used; an order that goes through on a card means this guard (or the worker) is broken.
                if totals["total"] > 0.009:
                    raise Stop("Gift card does not cover the full total — $%.2f would be charged to a card. Not placed; reload or re-allocate the gift card. A card is never used." % totals["total"])
                if (totals.get("items") or 0) > 0.009 and not ((totals.get("gift_card") or 0) > 0.009):
                    raise Stop("No gift card is applied at checkout, so the order was not placed (a card is never used)." + describe(page))
                stage[0] = "placing the order"
                progress(note="placing the order · total $" + format(totals["total"], ".2f"))
                stop_if_cancelled("final review")
                # FINAL FUNDS CHECK: the real cost (items+tax+shipping) can top the estimate once tax and
                # shipping are in. Ask DiceDrop whether the client's wallet still covers it; if not, do NOT
                # place — the order is marked insufficient funds and the gift card stays on the account.
                try:
                    _fc = call("/api/worker/v1/orders/" + order_id + "/progress", {"funds_check": True, "checkout": totals})
                except Exception:
                    _fc = None
                if isinstance(_fc, dict) and _fc.get("reject"):
                    raise Stop("Insufficient funds")
                if decline_prime(page):
                    progress(note="declined the Prime offer")
                    settle(page)
                order_id = place_order(page, label)
                if current_job.get("verify_note"):
                    # The order was created, so Amazon's payment check at checkout let it through.
                    # The remark stays on the order (and keeps it on a 3-minute watch for 50 minutes).
                    totals["verify"] = "Checkout passed through Amazon's payment-confirmation step (/cpe/)"
                if current_job.get("verify_seen"):
                    totals["verify_page"] = current_job["verify_seen"]
                # Record the order right away. Nothing after this line can undo it or cause it to be placed again.
                log("order placed on Amazon: " + str(order_id))
                progress(done=True, placed=True, amazon_order_id=order_id, checkout=totals,
                         note="ordered · " + (order_id or "order number not shown") + " · " + str(totals.get("gift", ""))
                         + (" · duplicate confirmed" if current_job.get("duplicate_confirmed") else "")
                         + (" · " + str(totals["verify"]) if totals.get("verify") else ""))
                current_job["recorded_done"] = True
                current_job["placed_id"] = order_id
                stage[0] = "capturing the tracking card"
                seen = {"state": "ordered", "delivery_estimate": "", "note": "", "tracking_number": "", "carrier": "", "screenshot": ""}
                if order_id:
                    try:
                        seen = check_order(page, {"id": job.get("id"), "amazon_order_id": order_id, "status": "ordered", "_label": label, "_tries": 10, "_wait": 12.0, "verify_attempts": 0,
                                                 "_verify_expected": bool(current_job.get("verify_note"))})
                    except Stop:
                        raise
                    except Exception as failure:
                        log("after ordering: could not look at the order: " + str(failure)[:200])
                if not seen.get("delivery_estimate") and current_job.get("thankyou_estimate"):
                    seen["delivery_estimate"] = current_job["thankyou_estimate"]
                # Checkout passed through Amazon's "Confirm your identity to complete this payment" (/cpe/) page.
                # Passing through it is no longer treated as a problem on its own. There are two cases, and they are
                # not the same: sometimes the worker gets STUCK on that page and the order can't go through — that is a
                # real Verify Payment. But when it gets PAST it and the order page shows the order, Amazon created it
                # and it reads like any normal order. In that case it is counted as Ordered and watched: it only turns
                # into Verify Payment if this first look — or a later routine account check — actually finds Amazon
                # holding, hiding, or cancelling it. check_order has already made that call above (seen["state"]).
                if current_job.get("verify_note"):
                    if seen.get("state") == "ordered":
                        trail("Checkout passed through Amazon's payment-confirmation step (/cpe/); the order then showed on "
                              "the order page, so it's counted as ordered and watched — it'll only surface if a later "
                              "check finds it flagged.")
                    else:
                        # Did not come back as a clean order (stuck on the identity page, or Amazon is holding it).
                        # Keep check_order's own verdict and show the identity page captured the moment it appeared.
                        if seen.get("note") == "Verify Payment" and current_job.get("verify_shot") and not seen.get("screenshot"):
                            seen["screenshot"] = current_job["verify_shot"]
                        trail("Checkout went through Amazon's payment-confirmation step (/cpe/) and the order page came back as "
                              + str(seen.get("note") or seen.get("state") or "unconfirmed") + " — see the order's status.")
                current_job["shot"] = seen.get("screenshot", "")
                log("after ordering: " + str(seen.get("state")) + ", estimate '" + str(seen.get("delivery_estimate")) + "', picture " + ("taken" if seen.get("screenshot") else "missing"))
                if seen.get("state") == "verify" or seen.get("delivery_estimate") or seen.get("screenshot") or seen.get("unseen"):
                    # The same report the regular order check sends: delivery window, proof picture, Verify Payment.
                    try:
                        call("/api/worker/v1/orders/" + str(job.get("id")) + "/check", seen)
                    except Exception as failure:
                        log("could not save the order's first look: " + str(failure)[:200])
                # The very last thing before this browser closes: read the account's real gift-card balance.
                # DiceDrop sets its own count for the account to this number, so the two never drift apart.
                try:
                    stage[0] = "reading the balance after the order"
                    page.goto(GC_BALANCE_PAGE, wait_until="domcontentloaded", timeout=60000)
                    pause(1.5, 2.5)
                    left = read_gc_balance(page)
                    if left is not None:
                        call("/api/worker/v1/orders/" + str(job.get("id")) + "/check",
                             {"step": "balance after the order: $" + format(float(left), ".2f"), "balance_after": left}, timeout=20)
                        log("balance after the order on " + label + ": " + str(left))
                    else:
                        log("balance after the order on " + label + " could not be read")
                except Stop:
                    raise
                except Exception as failure:
                    log("balance after the order could not be read: " + str(failure)[:160])
                # 0.94.0 — last of all: take the buyer's address back out of the address book.
                try:
                    stage[0] = "removing the buyer's address from the address book"
                    outcome = remove_saved_address(page, ship)
                    log("address book on " + label + ": " + outcome)
                    try:
                        call("/api/worker/v1/orders/" + str(job.get("id")) + "/check", {"step": "address book: " + outcome}, timeout=20)
                    except Exception:
                        pass
                except Stop:
                    raise
                except Exception as failure:
                    log("address book on " + label + " could not be cleaned: " + str(failure)[:160])
            return totals

        real = job.get("run_kind") == "place_order"
        totals, error, shot, _ = run_in_account_browser(
            label, lambda text: progress(note=text), work,
            reason=("place order " if real else "cart-only run ") + str(job.get("order_number", "")),
            summary=lambda r, e: (
                (True, "ordered · " + str(current_job.get("placed_id") or "") + (" · then: " + e[:200] if e else "")) if current_job.get("recorded_done")
                else (False, e) if e
                else (True, "cart ready · not ordered" + (" · total " + str((r or {}).get("total")) if (r or {}).get("total") is not None else ""))))
        totals = totals or {}
        if current_job.get("recorded_done"):
            pass  # the order was already recorded as placed; a later hiccup must not change that
        elif error and current_job.get("in_use") and not current_job.get("place_clicked"):
            # The account's browser is open on another computer: nothing was touched, so the order goes back in line.
            progress(done=True, release=True, note="waiting · " + label + "'s browser is open on another computer")
        elif error and "Multilogin agent did not start" in error and not current_job.get("place_clicked"):
            # This box's Multilogin is down: nothing was placed, so send the order back to be picked up on a healthy box.
            progress(done=True, release=True, note="this box's Multilogin is down · re-routing to another account")
        elif error:
            progress(done=True, error=error, note="stopped", screenshot=shot, place_uncertain=bool(current_job.get("place_clicked")))
        else:
            progress(done=True, note="cart ready · address added · " + str(totals.get("gift", "gift step skipped")) + " · not ordered", screenshot=shot, checkout=totals)
        log("cart run " + job.get("order_number", "") + " finished" + (": " + error if error else ""))
    except BaseException as failure:  # anything at all: the order must never be left looking unfinished
        log("run for " + str(job.get("order_number")) + " ended unexpectedly: " + repr(failure)[:300])
        if not current_job.get("recorded_done"):
            progress(done=True, error="The run ended unexpectedly: " + repr(failure)[:200], note="stopped", place_uncertain=bool(current_job.get("place_clicked")))
    finally:
        ship_log("job", "run " + str(job.get("order_number")) + " (" + str(job.get("run_kind")) + ")")
        current_job["shot"] = ""
        current_job["verify_note"] = ""
        current_job["verify_ai_ok"] = False
        current_job["in_use"] = False
        current_job["verify_reason"] = ""
        current_job["ai_read"] = ""
        current_job["verify_shot"] = ""
        current_job["verify_seen"] = ""
        current_job["whole_page"] = False
        current_job["text"] = ""
        job_lock.release()


# ---------------------------------------------------------------- main loop

def newer_version_available():
    try:
        request = urllib.request.Request(DD_URL + "/dd/version.txt", headers={"User-Agent": AGENT})
        latest = urllib.request.urlopen(request, timeout=15).read().decode().strip()
        return bool(latest) and latest != VERSION
    except Exception:
        return False


def main():
    if not TOKEN:
        log("No box token set. Run the install command from the DiceDrop VPS page.")
        time.sleep(60)
        return 1
    log("DiceDrop worker " + VERSION + " starting on " + socket.gethostname())
    ship_log("started")
    threading.Thread(target=watchdog, daemon=True).start()
    last_update_check = time.time()
    last_busy_check = [time.time()]
    while True:
        try:
            with state_guard:
                doing = " | ".join(running_text.values())
            state = doing or idle_state()
            reply = call("/api/worker/v1/heartbeat", {"version": VERSION, "hostname": socket.gethostname(), "state": state,
                "mlx_down": bool(mlx_state.get("down_at") and time.time() - mlx_state["down_at"] < 600)})
            job_lock.resize(reply.get("max_jobs") or 1)
            global ipapi_key_box
            if reply.get("ipapi_key"):
                ipapi_key_box = reply.get("ipapi_key")
            # A one-off IP-quality probe requested from the console: read the profile's proxy and check the IP
            # through ipapi.is, without opening the browser. Reports the result back and clears the request.
            if reply.get("ip_probe"):
                probe_name = reply.get("ip_probe")
                try:
                    res = run_ip_probe(probe_name, ipapi_key_box)
                except Exception as failure:
                    res = {"profile": probe_name, "error": str(failure)[:220]}
                try:
                    call("/api/worker/v1/ip-probe", res)
                    log("ip probe for " + str(probe_name) + ": " + json.dumps({k: v for k, v in res.items() if k != "password"})[:240])
                except Exception as failure:
                    log("could not report the ip probe: " + str(failure)[:160])
            # On-demand "Check IP" from the console — runs even while paused, no browser opens.
            for job in reply.get("ip_check_jobs", []):
                clabel = job.get("account_label") or ""
                if not clabel:
                    continue
                res = run_account_ip_check(clabel)
                try:
                    call("/api/worker/v1/ip-gate", {"op": "checked", "account": clabel, "result": res})
                    log("ip check for " + clabel + ": " + json.dumps({k: v for k, v in res.items() if k != "password"})[:200])
                except Exception as failure:
                    log("could not report the ip check for " + clabel + ": " + str(failure)[:140])
            # New warm-up browsers queued from the console: create the Multilogin profile (macOS Mimic +
            # mobile proxy, randomized carrier), one per beat so they appear one by one. No browser opens.
            for job in (reply.get("profile_create_jobs") or [])[:1]:
                clabel = job.get("account_label") or ""
                if not clabel:
                    continue
                try:
                    new_id, new_name = mlx_create_profile(clabel, job.get("spec") or {})
                    res = {"account": clabel, "profile_name": new_name, "profile_id": new_id}
                except Exception as failure:
                    res = {"account": clabel, "error": str(failure)[:300]}
                try:
                    call("/api/worker/v1/accounts/created", res)
                    log("created browser " + clabel + (": " + res["error"] if res.get("error") else " ok"))
                except Exception as failure:
                    log("could not record the browser creation for " + clabel + ": " + str(failure)[:160])
            if reply.get("desired_state") != "pause":
                for account in reply.get("accounts", []):
                    label = account.get("label")
                    if account.get("signin_requested") and label not in busy_accounts and job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("sign-in requested for " + label)
                        start_job(sign_in_job, label, label)
                    elif account.get("signin_requested") and time.time() - told_waiting.get(label, 0) > 45:
                        # The sign-in has to wait: say why on the account instead of leaving "waiting for the box".
                        told_waiting[label] = time.time()
                        why = ("this account is busy (" + (" | ".join(running_text.values()) or "another job") + ")") if label in busy_accounts else "the VPS is working at its limit; this is next"
                        try:
                            report(label, note="waiting · " + why[:140])
                        except Exception:
                            pass
                # Who each account's proxy address belongs to: looked up once per address, from the box itself.
                for check in reply.get("ip_checks", [])[:6]:
                    label, ip = check.get("account_label") or "", check.get("ip") or ""
                    if not label or not ip or time.time() - checked_addresses.get(ip, 0) < 600:
                        continue
                    checked_addresses[ip] = time.time()
                    try:
                        info = address_owner(ip)
                        call("/api/worker/v1/accounts/address", {"account": label, "ip": ip, "info": info})
                        log("address " + ip + " (" + label + "): " + info)
                    except Exception as failure:
                        log("could not look up address " + ip + ": " + str(failure)[:120])
                # An account's browser opened by hand from DiceDrop.
                for job in reply.get("browser_jobs", []):
                    label = job.get("account_label") or ""
                    if label and label not in busy_accounts and job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("live browser requested for " + label)
                        start_job(live_browser_job, label, label)
                for job in reply.get("order_jobs", []):
                    label = job.get("account_label") or ""
                    if job.get("run_kind") not in ("cart_only", "place_order") or not label:
                        continue
                    token = job.get("run_token") or job.get("id")
                    if token in started_orders or label in busy_accounts:
                        continue
                    if job_lock.acquire(blocking=False):
                        log(str(job.get("run_kind")) + " run requested for " + str(job.get("order_number")) + " on " + label)
                        start_job(cart_only_job, job, label, token)
                for job in reply.get("tracking_jobs", []):
                    label = job.get("account_label") or ""
                    if not job.get("orders") or not label or label in busy_accounts:
                        continue
                    # Leave ORDER_RESERVE slots free so an order check never fills the last slot an order needs.
                    if job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("order check due for " + label + " (" + str(len(job["orders"])) + " open)")
                        start_job(tracking_job, job, label)
                for job in reply.get("return_jobs", []):
                    label = job.get("account_label") or ""
                    if not job.get("orders") or not label or label in busy_accounts:
                        continue
                    # Leave ORDER_RESERVE slots free so a return check never fills the last slot an order needs.
                    if job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("return check due for " + label + " (" + str(len(job["orders"])) + " open)")
                        start_job(return_job, job, label)
                # Add a gift card onto an account (no order) — the engine's "redeem" step, on its own.
                for job in reply.get("redeem_jobs", []):
                    label = job.get("account_label") or ""
                    if not label or label in busy_accounts:
                        continue
                    if job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("gift-card redeem requested for " + label)
                        start_job(redeem_gift_card_job, job, label)
                # Read an account's live Amazon gift-card balance (no order, no card) so DiceDrop can reconcile.
                for job in reply.get("balance_jobs", []):
                    label = job.get("account_label") or ""
                    if not label or label in busy_accounts:
                        continue
                    if job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("balance check requested for " + label)
                        start_job(balance_check_job, job, label)
                # Warm-up browsing comes last: orders and order checks always go first.
                for job in reply.get("warmup_jobs", []):
                    label = job.get("account_label") or ""
                    if not label or label in busy_accounts:
                        continue
                    # Keep ORDER_RESERVE slots free for orders so warm-up never blocks a real order.
                    if job_lock.acquire(blocking=False, reserve=ORDER_RESERVE):
                        log("warm-up session due for " + label)
                        start_job(warm_up_job, label, label)
        except urllib.error.HTTPError as error:
            log("DiceDrop answered " + str(error.code) + ". " + error.read().decode()[:200])
        except Exception as error:
            log("could not reach DiceDrop: " + str(error))
        # A busy box used to never update. Now it stops taking new jobs once a newer worker is out, lets the
        # running ones finish, and restarts (at the latest 12 minutes on, past the longest a job may run).
        if job_lock.locked() and not DRAINING[0] and time.time() - last_busy_check[0] > 120:
            last_busy_check[0] = time.time()
            if newer_version_available():
                DRAINING[0] = time.time()
                log("a newer worker is available. finishing the running jobs, then restarting.")
        if DRAINING[0] and (not job_lock.locked() or time.time() - DRAINING[0] > 720):
            log("restarting to pick up the newer worker.")
            return 0
        if time.time() - last_update_check > UPDATE_CHECK_SECONDS and not job_lock.locked():
            last_update_check = time.time()
            if newer_version_available():
                log("a newer worker is available. restarting to pick it up.")
                return 0
        time.sleep(HEARTBEAT_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
