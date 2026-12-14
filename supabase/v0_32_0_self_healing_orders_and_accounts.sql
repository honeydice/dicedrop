-- v0.32.0 — Self-healing for stuck orders and unreachable accounts
--
-- Fixes two silent-failure classes that let orders and accounts rot overnight:
--
-- 1) Stuck-order funding loop. dd_requeue_stuck_orders used to re-queue a stalled order WITHOUT
--    blocklisting the account that stalled, so the dispatcher kept re-picking the same bad account —
--    an infinite funding loop (observed 55x on one account overnight). Now it adds the stalled account
--    to orders.failed_accounts (the dispatcher already excludes those), caps retries, parks truly dead
--    orders as an issue for a human, and ALSO auto-recovers orders parked in "issue" by an internal
--    box/browser failure (Multilogin/proxy/timeout) — while leaving real Amazon problems (verify
--    account, cancelled, address, out of stock) for a human.
--
-- 2) Silently unreachable accounts. An account whose last interaction failed (e.g. "Multilogin agent
--    did not start") could keep showing session_state='signed_in' while being completely unreachable,
--    with nothing re-checking it. dd_recheck_flagged now also retries these on a 45-min backoff, flags
--    the ones that stay broken past ~2h (turns a silent green account red), and relies on the worker's
--    next successful sign-in to clear the flag on its own.
--
-- Both run on the existing 5-minute pg_cron jobs (dicedrop-requeue-stuck, dicedrop-recheck-flagged).

-- ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dd_requeue_stuck_orders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  n int; m int;
  v_cap int := 6;   -- stop auto-retrying after this many attempts and hand the order to a human
begin
  -- 1) Fail the in-flight redeem jobs tied to funding/ordering orders stuck > 15 min with nothing placed.
  update public.card_redeem_jobs j set status='failed', finished_at=now(),
    result=coalesce(nullif(j.result,''),'auto-released: order stuck, re-queued')
  where j.status in ('requested','running')
    and exists (select 1 from public.orders o where o.buyer_account_id=j.account_id
                and o.status in ('funding','ordering') and o.amazon_order_id is null
                and o.claimed_at < now() - interval '15 minutes');

  -- 2) Blame the account that just stalled: add it to failed_accounts so the dispatcher will NOT pick it
  --    again (this is the funding-loop fix — it used to re-queue onto the same account), and count the try.
  update public.orders o set
    failed_accounts = case
      when o.buyer_account_id is not null
           and not (o.buyer_account_id = any(coalesce(o.failed_accounts,'{}'::uuid[])))
      then array_append(coalesce(o.failed_accounts,'{}'::uuid[]), o.buyer_account_id)
      else coalesce(o.failed_accounts,'{}'::uuid[]) end,
    retry_count = coalesce(o.retry_count,0) + 1,
    updated_at = now()
  where o.status in ('funding','ordering') and o.amazon_order_id is null
    and o.claimed_at < now() - interval '15 minutes';

  -- 3a) Burned too many accounts → stop looping, park as a real issue for a human (clear the blocklist
  --     so a manual retry starts fresh).
  update public.orders o set status='issue', buyer_account_id=null, box_id=null, claimed_at=null,
    needs_attention=true, attention_reason='Could not fund or place after several buyer accounts',
    issue_reason=coalesce(nullif(o.issue_reason,''),'Could not fund or place after several buyer accounts'),
    failed_accounts='{}'::uuid[], auto_order_at=null, updated_at=now()
  where o.status in ('funding','ordering') and o.amazon_order_id is null
    and o.claimed_at < now() - interval '15 minutes'
    and coalesce(o.retry_count,0) >= v_cap;

  -- 3b) Otherwise re-queue onto a DIFFERENT account (the stalled one is now excluded), with a short backoff.
  update public.orders o set status='pending', buyer_account_id=null, box_id=null, claimed_at=null,
    run_note='Auto re-queued onto a different account (previous one stalled)',
    auto_order_at = now() + (least(coalesce(o.retry_count,1),6) * interval '1 minute'),
    issue_reason=null, held_reason=null, needs_attention=false, attention_reason=null,
    metadata = coalesce(o.metadata,'{}'::jsonb) - 'unfunded_since', updated_at=now()
  where o.status in ('funding','ordering') and o.amazon_order_id is null
    and o.claimed_at < now() - interval '15 minutes'
    and coalesce(o.retry_count,0) < v_cap;
  get diagnostics n = row_count;

  -- 4) Recover orders parked in 'issue' by an INTERNAL failure (box/Multilogin/proxy/timeout) — but ONLY
  --    if the client was NEVER told. If an error webhook (order.issue / insufficient / cancelled) has been
  --    DELIVERED to the client, the order is in client-visible limbo: we must NOT silently re-order it (the
  --    client may have ordered it themselves or chosen to cancel). It re-runs only when the client retries
  --    from DiceOps. Real Amazon problems are also left for a human.
  update public.orders o set
    failed_accounts = case
      when o.buyer_account_id is not null
           and not (o.buyer_account_id = any(coalesce(o.failed_accounts,'{}'::uuid[])))
      then array_append(coalesce(o.failed_accounts,'{}'::uuid[]), o.buyer_account_id)
      else coalesce(o.failed_accounts,'{}'::uuid[]) end,
    retry_count = coalesce(o.retry_count,0) + 1,
    status='pending', buyer_account_id=null, box_id=null, claimed_at=null,
    run_note='Auto-retrying after a box/browser failure (client not yet notified)',
    auto_order_at = now() + interval '1 minute',
    issue_reason=null, held_reason=null, needs_attention=false, attention_reason=null,
    metadata = coalesce(o.metadata,'{}'::jsonb) - 'unfunded_since', updated_at=now()
  where o.status='issue' and o.amazon_order_id is null
    and coalesce(o.retry_count,0) < v_cap
    and o.updated_at < now() - interval '3 minutes'
    and coalesce(o.metadata->>'awaiting_client','') <> 'true'
    and not exists (
      select 1 from public.webhook_deliveries w
      where w.order_id = o.id
        and w.event in ('order.issue','order.insufficient_funds','order.insufficient_credits','order.cancelled')
        and w.sent_at is not null)
    and (o.issue_reason is null
         or o.issue_reason ilike '%multilogin%' or o.issue_reason ilike '%did not start%'
         or o.issue_reason ilike '%404%' or o.issue_reason ilike '%not found%'
         or o.issue_reason ilike '%browser%' or o.issue_reason ilike '%box%'
         or o.issue_reason ilike '%stuck%' or o.issue_reason ilike '%timeout%'
         or o.issue_reason ilike '%timed out%' or o.issue_reason ilike '%network%'
         or o.issue_reason ilike '%proxy%' or o.issue_reason ilike '%processing%'
         or o.issue_reason ilike '%try again%' or o.issue_reason ilike '%could not order%')
    and coalesce(o.issue_reason,'') not ilike '%verify account%'
    and coalesce(o.issue_reason,'') not ilike '%unusual account%'
    and coalesce(o.issue_reason,'') not ilike '%cancel%'
    and coalesce(o.issue_reason,'') not ilike '%address%'
    and coalesce(o.issue_reason,'') not ilike '%out of stock%'
    and coalesce(o.issue_reason,'') not ilike '%unavailable%'
    and coalesce(o.issue_reason,'') not ilike '%insufficient%'
    and coalesce(o.issue_reason,'') not ilike '%several buyer accounts%';
  get diagnostics m = row_count;

  return n + m;
end$function$;

-- ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dd_recheck_flagged()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare n int; r int; f int;
begin
  -- (A) Existing: nudge a stale bot-check / verification flag back through the sign-in path within a 3h
  --     window, so a transient (often proxy-induced) flag re-evaluates instead of sitting forever.
  update public.buyer_accounts
  set signin_requested_at = now()
  where stage = 'live'
    and signin_requested_at is null
    and hold_reason is null
    and box_id is not null
    and (in_use_until is null or in_use_until < now())
    and (robot_check_at is not null or session_state = 'verification')
    and coalesce(robot_check_at, activity_at) <= now() - interval '8 minutes'
    and coalesce(robot_check_at, activity_at) >  now() - interval '3 hours';
  get diagnostics n = row_count;

  -- (B) RETRY unreachable accounts: the account's MOST RECENT interaction ended in an error and never
  --     recovered. These can still look signed in, so nothing re-checks them and their orders go
  --     unmonitored. Re-queue a sign-in so the worker re-verifies. Backoff: at most once every 45 min.
  --     Keeps retrying until a sign-in succeeds (last_seen_at then moves past last_error_at and it drops
  --     out of this set on its own).
  update public.buyer_accounts a
  set signin_requested_at = now()
  where a.stage = 'live'
    and a.status in ('active','warming')
    and a.signin_requested_at is null
    and a.hold_reason is null
    and a.robot_check_at is null
    and a.session_state <> 'verification'
    and a.box_id is not null
    and (a.in_use_until is null or a.in_use_until < now())
    and a.last_error is not null
    and a.last_error_at is not null
    and a.last_error_at >= coalesce(a.last_seen_at, 'epoch'::timestamptz)
    and a.last_error_at <= now() - interval '45 minutes';
  get diagnostics r = row_count;

  -- (C) FLAG as 'needs_sign_in' ONLY when the failure is genuinely an Amazon SIGN-IN / session problem.
  --     A box/Multilogin/proxy failure ("agent did not start", 404, timeout) is infrastructure — the
  --     account is still signed in, so flagging it "sign-in needed" is wrong and alarming (it opens fine
  --     when you check it by hand). Those are left signed_in and silently re-verified by (B). Only a real
  --     sign-in error turns the account red; the worker's next successful sign-in clears it automatically.
  update public.buyer_accounts a
  set session_state = 'needs_sign_in'
  where a.stage = 'live'
    and a.status in ('active','warming')
    and a.session_state = 'signed_in'
    and a.hold_reason is null
    and a.robot_check_at is null
    and a.box_id is not null
    and a.last_error is not null
    and a.last_error_at is not null
    and a.last_error_at >= coalesce(a.last_seen_at, 'epoch'::timestamptz)
    and a.last_error_at <= now() - interval '2 hours'
    and (a.last_error ilike '%sign-in%' or a.last_error ilike '%sign in%'
         or a.last_error ilike '%signin%' or a.last_error ilike '%log in%'
         or a.last_error ilike '%login%' or a.last_error ilike '%password%'
         or a.last_error ilike '%session%' or a.last_error ilike '%asking this account%'
         or a.last_error ilike '%not signed in%')
    and a.last_error not ilike '%multilogin%'
    and a.last_error not ilike '%agent did not start%'
    and a.last_error not ilike '%did not start%'
    and a.last_error not ilike '%box%'
    and a.last_error not ilike '%proxy%'
    and a.last_error not ilike '%browser%'
    and a.last_error not ilike '%404%'
    and a.last_error not ilike '%timeout%'
    and a.last_error not ilike '%timed out%'
    and a.last_error not ilike '%network%'
    and a.last_error not ilike '%processing%';
  get diagnostics f = row_count;

  return n + r + f;
end$function$;
