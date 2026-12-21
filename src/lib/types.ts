export type OrderStatus =
  | 'pending'
  | 'funding'
  | 'ordering'
  | 'ordered'
  | 'shipped'
  | 'delivered'
  | 'issue'
  | 'held'
  | 'cancelled';

export interface Named {
  id: string;
  name: string;
}

export interface OpsOrder {
  id: string;
  dd_number: string;
  auto_order_at: string | null;
  run_requested_at: string | null;
  run_kind: string | null;
  run_note: string | null;
  hidden_at: string | null;
  session_trail: { at: string; text: string }[] | null;
  session_trail_at: string | null;
  checkout: { items?: number | null; shipping?: number | null; tax?: number | null; total?: number | null; raw?: string; gift?: string; delivery_estimate?: string } | null;
  ship_name: string | null;
  ship_line1: string | null;
  ship_city: string | null;
  ship_postal: string | null;
  snapshot_at: string | null;
  needs_attention: boolean;
  attention_reason: string | null;
  no_screenshot_at?: string | null; // 0.57.0: bought, but no screenshot after 15 minutes of retries (operator check only)
  status: OrderStatus;
  cancel_requested: boolean;
  source: string;
  order_number: string;
  line_id: string | null;
  store_code: string | null;
  title: string | null;
  photo_url: string | null;
  asin: string | null;
  quantity: number;
  buyer_name: string | null;
  buyer_username: string | null;
  ship_state: string | null;
  sale_price: number | null;
  sale_fees: number | null;
  est_cost: number | null;
  buy_cost: number | null;
  profit: number | null;
  amazon_order_id: string | null;
  tracking_number: string | null;
  carrier: string | null;
  issue_reason: string | null;
  /** Return tracking: null = no return, 'in_progress' = return opened/label made, 'completed' = received/refunded. */
  return_state?: 'in_progress' | 'completed' | null;
  return_opened_at?: string | null;
  return_completed_at?: string | null;
  return_note?: string | null;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  placed_at: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  client_id: string;
  client_name: string;
  account_label: string | null;
  /** Where the order is bought/fulfilled from — 'amazon', 'walmart', 'tiktok'. Shown as a marketplace tag. */
  marketplace?: string | null;
  box_name: string | null;
  stuck: boolean;
}

export interface OpsOrders {
  orders: OpsOrder[];
  total_orders: number;
  spent_today: number;
  pending_count: number;
  pending_missing_cost: number;
  pending_cogs: number;
  pending_tax: number;
  clients: Named[];
}

export interface OpsOverview {
  orders: {
    received_24h: number;
    placed_24h: number;
    pending: number;
    ordering: number;
    stuck: number;
    issues: number;
    held: number;
    awaiting_tracking: number;
    oldest_pending_minutes: number | null;
    spent_today: number;
  };
  boxes: { total: number; online: number; paused: number };
  accounts: { total: number; ready: number; attention: number; paused: number; unassigned: number; robot_checks: number; holds: number };
  clients: {
    id: string;
    name: string;
    status: 'active' | 'paused';
    orders_24h: number;
    pending: number;
    issues: number;
    last_order_at: string | null;
  }[];
  issues: {
    id: string;
    order_number: string;
    title: string | null;
    issue_reason: string | null;
    updated_at: string;
    client_name: string;
    account_label: string | null;
    box_name: string | null;
  }[];
  hourly: { hour: string; received: number; placed: number }[];
}

export interface OpsKey {
  id: string;
  name: string;
  key_prefix: string;
  webhook_url: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  orders_24h: number;
}

export interface OpsClient {
  id: string;
  name: string;
  auto_order: boolean;
  status: 'active' | 'paused' | 'archived';
  created_at: string;
  orders_total: number;
  orders_24h: number;
  spent_today: number;
  pending: number;
  issues: number;
  last_order_at: string | null;
  /** Client wallet: money paid in minus order costs fulfilled. */
  current_balance: number;
  deposits_total: number;
  charged_total: number;
  /** Order credits: one consumed per order, refunded on cancel. Zero blocks new orders. */
  credits: number;
  /** In-flight orders (funding/ordering) that will each consume a credit on success. */
  credits_in_flight: number;
  keys: OpsKey[];
}

export interface CreditPackage {
  code: string;
  credits: number;
  price: number;
}

export type AccountStatus = 'warming' | 'active' | 'paused' | 'locked';
export type SessionState = 'unknown' | 'signed_in' | 'needs_sign_in' | 'verification' | 'locked';

export interface OpsAccount {
  id: string;
  label: string;
  login_email: string | null;
  status: AccountStatus;
  session_state: SessionState;
  daily_order_cap: number;
  daily_spend_cap: number | null;
  proxy_label: string | null;
  card_bank: string | null;
  card_last4: string | null;
  notes: string | null;
  last_seen_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  box_id: string | null;
  box_name: string | null;
  box_online: boolean | null;
  visibility: 'public' | 'private';
  allowed_clients: string[];
  allowed_names: string[];
  supplier: string;
  /** Account country — 'us' or 'il'. A tag, not part of the label (all Amazon accounts are AA###). */
  country?: string;
  region: string;
  billing_name: string | null;
  billing_zip: string | null;
  billing_phone: string | null;
  card_id: string | null;
  /** Cap on open (placed-but-not-yet-shipped: status 'ordered') orders. null = no limit. */
  max_pending_orders: number | null;
  /** Live count of open orders (status 'ordered'; shipped is closed) on this account. */
  open_orders: number;
  /** Resting until this time after an order (random 45–60 min); not pickable while in the future. */
  cooldown_until: string | null;
  /** Set when the account is in a test group (shown as a B tag). */
  test_group?: string | null;
  /** Which side of the gift-card A/B test the account is on: 'A' (normal limits) or 'B' ($50 cards). */
  ab_group?: 'A' | 'B' | null;
  /** Set when the account came back after a day or more away on a different city: it rests until this time. */
  risk_until?: string | null;
  risk_reason?: string | null;
  drain_only?: boolean | null;
  drain_reason?: string | null;
  auto_tracking: boolean;
  order_scan: boolean;
  /** Warm-up: until this time the account only browses and gets no orders. */
  /** Amazon has the account on hold (its own words), until it is verified. No orders are sent to it. */
  /** Amazon showed this account its "are you a person" page. Warm-up and orders wait until a later visit finds Amazon normal. */
  robot_check_at?: string | null;
  /** Its Multilogin browser was open on another computer a moment ago, so the worker is leaving it alone. */
  in_use_elsewhere?: boolean;
  /** False: the account is still checked for shipping, but no new order is sent to it. */
  ordering_enabled?: boolean;
  /** Non-Prime account: only orders with a base cost of $35+ (the free-ship threshold) are sent to it. */
  non_prime?: boolean;
  /** Which browser the account runs in: kameleo (default) or multilogin, with the name of its Multilogin profile. */
  engine?: string;
  mlx_profile?: string | null;
  mlx_found?: boolean;
  /** Who the outgoing (proxy) address belongs to: provider and city. */
  exit_ip_info?: string | null;
  hold_reason?: string | null;
  hold_at?: string | null;
  /** The account's VPS browser opened to use by hand: starting, opening, open (with its address), closing. */
  browser_state?: string | null;
  browser_url?: string | null;
  browser_note?: string | null;
  warmup_until?: string | null;
  warmup_days?: number | null;
  /** When the account entered warm-up (its creation date); used to show "N Days Warming". */
  warmup_started_at?: string | null;
  warmup_last_at?: string | null;
  warmup_sessions?: number;
  warmup_next_at?: string | null;
  /** Google warmth gauge: 'clean' = Google let it search with no captcha (warm), 'captcha' = challenged (cold). */
  warm_google?: 'clean' | 'captcha' | null;
  /** Consecutive clean-Google sessions — higher = more convincingly warm / closer to graduation-ready. */
  warm_google_streak?: number;
  stage?: 'live' | 'warmup' | 'archived' | 'banned';
  ip_last?: { ip?: string; carrier?: string; is_mobile?: boolean; pass?: boolean; tried?: number; region?: string; city?: string } | null;
  ip_target_location?: string | null;
  ip_home_carrier?: string | null;
  ip_home_region?: string | null;
  ip_check_requested_at?: string | null;
  ip_gate_on?: boolean;
  /** Real-time: what a worker is doing on this account right now (e.g. "Browsing — searched 'cat food'"). */
  activity?: string | null;
  activity_at?: string | null;
  password_set: boolean;
  email_password_set?: boolean;
  awaiting_tracking: number;
  signin_requested_at: string | null;
  signin_note: string | null;
  exit_ip: string | null;
  has_profile: boolean;
  snapshot_at: string | null;
  orders_today: number;
  spent_today: number;
  /** Current gift-card balance loaded on this account (sum of its cards' remaining). */
  gc_balance: number;
  orders_total: number;
  /** When the first order was actually placed on this account (null = none placed yet). Basis for avg orders/day. */
  first_order_at?: string | null;
  /** When the most recent order was placed on this account (null = none placed yet). */
  last_order_at?: string | null;
  /** Maturity tier: 0 warm-up (no first order), 1/2/3 by clean-order volume. */
  tier?: number;
  /** When true, the tier and its caps are pinned manually and auto-progression won't touch them. */
  tier_locked?: boolean;
  /** Per-order price ceiling set by the tier (null = any price). */
  price_max?: number | null;
  /** Count of clean orders (ordered/shipped/delivered) — drives tier progression. */
  clean_orders?: number;
  /** WSM funds fenced on this account for Prime (held out of orderable balance). */
  prime_reserve?: number | null;
  /** When Prime was marked active (trial start). */
  prime_started_at?: string | null;
  /** Estimated next Prime renewal date (yyyy-mm-dd). */
  prime_renews_at?: string | null;
  /** Last time the worker read this account's live Amazon balance. */
  balance_checked_at?: string | null;
  /** The live Amazon gift-card balance the worker last reported. */
  gc_balance_reported?: number | null;
  /** Set when Amazon cancelled an order on this account — ordering is paused until an operator reviews it. */
  review_reason?: string | null;
  review_at?: string | null;
  /** All-time amount spent (sum of buy_cost) on this account. */
  spent_total: number;
  /** All-time count of orders on this account that have a return (in progress or completed). */
  returns_total: number;
  /** Count of returns on this account still in progress. */
  returns_open: number;
  open_issues: number;
  current_order: string | null;
  totp_enabled: boolean;
  totp_set_at: string | null;
  totp_code: string | null;
}

export interface OpsDataUsage {
  today_bytes: number;
  month_bytes: number;
  total_bytes: number;
  daily: { day: string; bytes: number }[];
}

export interface OpsAccounts {
  accounts: OpsAccount[];
  totp_expires_in: number;
  /** Unassigned 'new' gift-card balance in the library (reserve) — part of order $ capacity. */
  reserve?: number;
  boxes: Named[];
  clients: Named[];
  cards: OpsCard[];
  ip_gate?: { enabled: boolean; before_orders: boolean; budget: number; used: number } | null;
}

export interface OpsWaitlistEntry {
  id: string;
  email: string;
  marketplace: string | null;
  monthly_orders: string | null;
  comment: string | null;
  created_at: string;
}

export interface OpsProxy {
  id: string;
  provider: string | null;
  label: string;
  host: string;
  port: number;
  username: string | null;
  password_set: boolean;
  account_id: string | null;
  account_label: string | null;
}

export interface OpsCard {
  id: string;
  bank: string;
  last4: string;
  nickname: string | null;
  accounts: number;
}

export type BoxState = 'run' | 'pause' | 'drain';

export interface OpsBox {
  id: string;
  name: string;
  hostname: string | null;
  worker_version: string | null;
  desired_state: BoxState;
  reported_state: string | null;
  token_prefix: string | null;
  last_heartbeat: string | null;
  last_error: string | null;
  last_error_at: string | null;
  notes: string | null;
  created_at: string;
  connection: 'online' | 'offline' | 'never';
  has_token: boolean;
  provider: string;
  provider_instance_id: number | null;
  server_label: string | null;
  server_status: string | null;
  server_ip: string | null;
  server_region: string | null;
  server_cpu: number | null;
  server_ram_mb: number | null;
  server_disk_mb: number | null;
  server_product: string | null;
  server_error: string | null;
  server_synced_at: string | null;
  last_action: { type: string; actor: string; created_at: string } | null;
  placed_today: number;
  open_issues: number;
  working: { id: string; order_number: string; title: string | null; claimed_at: string; account_label: string | null; stuck: boolean }[];
  accounts: {
    id: string;
    label: string;
    status: AccountStatus;
    session_state: SessionState;
    daily_order_cap: number;
    last_seen_at: string | null;
    last_error: string | null;
    orders_today: number;
  }[];
}

export interface OpsBoxes {
  boxes: OpsBox[];
  queue: { id: string; order_number: string; title: string | null; created_at: string; ship_by: string | null; client_name: string }[];
  pending_total: number;
  contabo: { connected: boolean; last_sync_at: string | null; last_sync_error: string | null } | null;
}

export interface OpsCard {
  id: string;
  brand: string;
  face_value: number;
  code_mask: string;
  status: 'new' | 'assigned' | 'used' | 'lost' | 'paused' | 'refunded';
  account_label: string | null;
  remaining: number;
  batch: string | null;
  note?: string | null;
  rejections?: number;
  supplier?: string | null;
  supplier_order?: string | null;
  amazon_said?: string | null;
  has_proof?: boolean;
  reject_account?: string | null;
  reject_at?: string | null;
  loaded: string;
}

export interface OpsCards {
  cards: OpsCard[];
  stats: {
    new_balance: number;
    new_count: number;
    paused_count?: number;
    total_cards: number;
    assigned_balance: number;
    assigned_accounts: number;
    spend: number;
    loss: number;
    loss_accounts: number;
  };
}

export interface OpsLedgerRow {
  id: string;
  seq: number;
  kind: 'assigned' | 'spent' | 'refunded' | 'hold' | 'loss' | 'adjust';
  amount: number;
  balance_after: number | null;
  account_label: string | null;
  dd_number: string | null;
  card_mask: string | null;
  /** The client (workspace) whose order drove this entry, when it came from an order. */
  client_name: string | null;
  /** The account's total gift-card pool balance after this entry. */
  account_balance_after: number | null;
  note: string | null;
  hash: string;
  at: string;
  at_iso: string;
}

export interface OpsLedger {
  rows: OpsLedgerRow[];
}

export interface ContaboStatus {
  connected: boolean;
  api_user: string | null;
  last_sync_at: string | null;
  last_sync_error: string | null;
  instance_count: number;
  ignored: number;
}
