-- DiceDrop v0.57.2 — "retry screenshot" for one order, with a plain reason when it fails.
-- dd_ops_screenshot_retry asks the order's Amazon account to look at it now (refuses up front, with why, when the
-- account cannot: removed, on hold, no box, signed out). dd_ops_screenshot_retry_status follows it: screenshot
-- saved / why not (the worker's own reason from worker 0.84.2, or what the account reported) / nobody picked it up.

create or replace function public.dd_ops_screenshot_retry(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  o public.orders%rowtype;
  a public.buyer_accounts%rowtype;
begin
  if not public.dd_is_platform_admin() then
    raise exception 'operators only';
  end if;
  select * into o from public.orders where id = p_order;
  if not found then raise exception 'Order not found.'; end if;
  if o.amazon_order_id is null then
    raise exception 'No Amazon order number on this order, so there is nothing to picture. Check the account''s Your Orders by hand.';
  end if;
  select * into a from public.buyer_accounts where id = o.buyer_account_id;
  if a.id is null then raise exception 'The Amazon account this order was placed on has been removed.'; end if;
  if a.box_id is null then raise exception '% is not on a box, so no VPS can open it.', a.label; end if;
  if a.hold_reason is not null then raise exception '% is on hold at Amazon: %', a.label, a.hold_reason; end if;
  if a.session_state is distinct from 'signed_in' then
    raise exception '% is not signed in (%). Sign it in first, then retry.', a.label, coalesce(a.session_state, 'unknown');
  end if;
  update public.buyer_accounts set tracking_requested_at = now() where id = a.id;
  update public.orders set metadata = coalesce(metadata, '{}'::jsonb)
    || jsonb_build_object('shot_retry', jsonb_build_object('at', now(), 'account', a.label))
  where id = o.id;
  insert into public.order_events (workspace_id, order_id, type, actor) values (o.workspace_id, o.id, 'screenshot_retry', 'operator');
  return jsonb_build_object('ok', true, 'account', a.label,
    'busy', (a.in_use_until is not null and a.in_use_until > now()));
end;
$$;

create or replace function public.dd_ops_screenshot_retry_status(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  o public.orders%rowtype;
  a public.buyer_accounts%rowtype;
  v_at timestamptz;
  v_last text;
  v_last_at timestamptz;
begin
  if not public.dd_is_platform_admin() then
    raise exception 'operators only';
  end if;
  select * into o from public.orders where id = p_order;
  if not found or not (coalesce(o.metadata, '{}'::jsonb) ? 'shot_retry') then
    return jsonb_build_object('done', true, 'ok', false, 'step', 'no retry was asked for this order');
  end if;
  v_at := (o.metadata -> 'shot_retry' ->> 'at')::timestamptz;
  select * into a from public.buyer_accounts where id = o.buyer_account_id;
  select e ->> 'text', (e ->> 'at')::timestamptz into v_last, v_last_at
    from jsonb_array_elements(coalesce(o.metadata -> 'session_trail', '[]'::jsonb)) e
    where e ->> 'text' not ilike 'session finished%'
    order by (e ->> 'at')::timestamptz desc limit 1;

  if exists (select 1 from public.order_proofs p where p.order_id = o.id and p.taken_at > v_at
             and p.kind in ('ordered', 'shipped', 'delivered')) then
    return jsonb_build_object('done', true, 'ok', true, 'step', 'screenshot saved');
  end if;
  if nullif(o.metadata ->> 'last_amazon_check', '')::timestamptz > v_at then
    return jsonb_build_object('done', true, 'ok', false, 'step',
      'checked, no screenshot · ' || coalesce(case when v_last_at > v_at then v_last end, 'the VPS read the order but sent no picture (older worker, no reason given)'));
  end if;
  if a.last_tracking_check_at > v_at then
    return jsonb_build_object('done', true, 'ok', false, 'step',
      'the check ran but could not look at this order · ' || coalesce(nullif(a.last_error, ''), case when v_last_at > v_at then v_last end, 'no reason given'));
  end if;
  if v_last_at > v_at and v_last ilike 'could not%' then
    return jsonb_build_object('done', true, 'ok', false, 'step', v_last);
  end if;
  if v_at < now() - interval '10 minutes' then
    return jsonb_build_object('done', true, 'ok', false, 'step',
      'no VPS picked it up in 10 minutes · ' || coalesce(a.label, 'the account') ||
      case when a.in_use_until > now() then ' is busy with another job'
           when a.tracking_requested_at is not null then ' still has the check waiting (its box may be offline or busy)'
           else ' did not report back' end);
  end if;
  return jsonb_build_object('done', false, 'ok', false, 'step',
    coalesce(case when v_last_at > v_at then v_last end, 'asked · waiting for the VPS to pick it up'));
end;
$$;
