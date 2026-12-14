-- v0.33.0 — Pure-pool box dispatch (no per-account box pinning)
--
-- Every live account runs on Multilogin, whose profiles live in the cloud and can open on ANY healthy
-- box. So the per-account "home box" is just a soft preference, not a requirement. This drops the home-box
-- tiebreaker entirely: dd_dispatch_order now picks the box purely by least active load (fewest
-- ordering/funding jobs, newest heartbeat as a stable tiebreaker), so each new order flows to whichever
-- healthy box has a free slot and the fleet self-balances up to the per-box cap (platform_settings.
-- orders_at_once). A Kameleo account — whose profile physically lives on one box — is still constrained
-- to its own box by the box-candidate WHERE clause, so this is safe if a Kameleo account is ever added.
--
-- Only the box-selection ORDER BY and the now-obsolete "home box down" run_note/event wording changed;
-- all double-order guards, caps, the failed_accounts blocklist, funding and gift-card logic are untouched.

CREATE OR REPLACE FUNCTION public.dd_dispatch_order(p_order uuid, p_kind text, p_actor text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  o public.orders%rowtype;
  a public.buyer_accounts%rowtype;
  v_box uuid; v_box_name text;
  v_cap int := coalesce((select orders_at_once from public.platform_settings limit 1), 1);
  v_pool numeric; v_need numeric; v_gap numeric; v_card gift_cards%rowtype; v_tail text; v_maxcard numeric;
begin
  if p_kind not in ('cart_only','place_order') then raise exception 'unknown run kind'; end if;
  select * into o from public.orders where id = p_order for update;
  if not found then raise exception 'order not found'; end if;
  if o.status not in ('held','pending','issue') then
    raise exception 'This order is % and cannot be run right now.', o.status;
  end if;
  if o.amazon_order_id is not null then
    raise exception 'This order already has an Amazon order number (%). It will not be placed twice.', o.amazon_order_id;
  end if;

  if o.workspace_id is not null
     and (public.dd_credit_balance(o.workspace_id)
          - (select count(*) from public.orders x where x.workspace_id = o.workspace_id and x.status in ('funding','ordering'))) < 1 then
    raise exception 'Client is out of order credits. Add credits to place more.';
  end if;

  if o.workspace_id is not null and coalesce(o.est_cost,0) > 0
     and coalesce(o.est_cost,0) > coalesce((select balance_after from public.client_ledger where workspace_id = o.workspace_id order by seq desc limit 1), 0) then
    raise exception 'Client wallet is short for this order (needs $%).', to_char(o.est_cost,'FM999990.00');
  end if;

  v_need := greatest(coalesce(o.est_cost,0) * 1.15, coalesce(o.est_cost,0) + 0.50);
  select acc.* into a
  from public.buyer_accounts acc
  where acc.status in ('active','warming')
    and acc.session_state in ('signed_in','unknown','needs_sign_in')
    and acc.password_set and (acc.proxy_id is not null or acc.engine = 'multilogin')
    and acc.robot_check_at is null
    and (acc.in_use_until is null or acc.in_use_until < now())
    and acc.ordering_enabled
    and (acc.price_max is null or coalesce(o.est_cost,0) <= acc.price_max)
    and (acc.cooldown_until is null or acc.cooldown_until <= now())
    and acc.stage = 'live'
    and (acc.warmup_until is null or acc.warmup_until <= now())
    and acc.browser_state is null
    and acc.hold_reason is null
    and acc.box_id is not null
    and (acc.visibility = 'public' or o.workspace_id = any(acc.allowed_clients))
    and acc.id <> all(coalesce(o.failed_accounts, '{}'::uuid[]))
    and not exists (select 1 from public.orders x where x.buyer_account_id = acc.id and x.status in ('ordering','funding'))
    and (select count(*) from public.orders x where x.buyer_account_id = acc.id and x.placed_at >= public.dd_day_start() and x.status not in ('cancelled','issue')) < coalesce(acc.daily_order_cap, 1000000)
    and (acc.max_pending_orders is null or (select count(*) from public.orders x where x.buyer_account_id = acc.id and x.status = 'ordered') < acc.max_pending_orders)
    and exists (
      select 1 from public.boxes rb
      where rb.last_heartbeat > now() - interval '90 seconds'
        and coalesce(rb.server_status,'') <> 'gone'
        and (rb.mlx_failed_at is null or rb.mlx_failed_at < now() - interval '10 minutes')
        and (rb.id = acc.box_id or acc.engine = 'multilogin')
        and (select count(*) from public.orders x where x.box_id = rb.id and x.status in ('ordering','funding')) < v_cap
    )
  order by (acc.id = o.buyer_account_id) desc,
           (acc.session_state = 'signed_in') desc,
           ((select coalesce(sum(g.remaining),0) from public.gift_cards g where g.account_id = acc.id and g.status in ('assigned','new')) >= v_need) desc,
           (select count(*) from public.orders x where x.buyer_account_id = acc.id and x.placed_at >= public.dd_day_start()),
           (select max(x.claimed_at) from public.orders x where x.buyer_account_id = acc.id) nulls first,
           acc.label
  limit 1;
  if not found then
    raise exception 'No account is free right now. Each needs a saved password, a proxy, an online VPS, and room under its daily limit.';
  end if;

  -- Pure pool: a Multilogin account can run on ANY healthy box, so pick purely by least active load
  -- (fewest ordering/funding jobs), newest heartbeat as a stable tiebreaker. No home-box pinning.
  -- A Kameleo account (profile lives on one box) is still constrained to its own box by the WHERE below.
  select rb.id, rb.name into v_box, v_box_name
  from public.boxes rb
  where rb.last_heartbeat > now() - interval '90 seconds'
    and coalesce(rb.server_status,'') <> 'gone'
    and (rb.mlx_failed_at is null or rb.mlx_failed_at < now() - interval '10 minutes')
    and (rb.id = a.box_id or a.engine = 'multilogin')
    and (select count(*) from public.orders x where x.box_id = rb.id and x.status in ('ordering','funding')) < v_cap
  order by (select count(*) from public.orders x where x.box_id = rb.id and x.status in ('ordering','funding')),
           rb.last_heartbeat desc
  limit 1;
  if v_box is null then
    raise exception 'No healthy box is free to run this order right now.';
  end if;

  v_need := greatest(coalesce(o.est_cost,0) * 1.15, coalesce(o.est_cost,0) + 0.50);
  v_maxcard := case coalesce(a.tier,0) when 0 then 10 when 1 then 15 when 2 then 25 else null end;
  select greatest(0, coalesce(sum(remaining),0) - coalesce(a.prime_reserve,0)) into v_pool from gift_cards where account_id = a.id and status in ('assigned','new');

  if v_pool >= v_need then
    update public.orders set status='ordering', buyer_account_id=a.id, box_id=v_box, claimed_at=now(),
      run_requested_at=now(), run_kind=p_kind,
      run_note='waiting for the box '||v_box_name,
      issue_reason=null, auto_order_at=null, metadata=coalesce(metadata,'{}'::jsonb) - 'place_uncertain' - 'unfunded_since'
    where id=o.id;
    insert into public.order_events (workspace_id, order_id, type, detail, actor)
      values (o.workspace_id, o.id, case when p_kind='place_order' then 'place_order' else 'order_now' end,
              (case when p_kind='place_order' then 'real order · ' else 'cart only · ' end)||a.label||' on '||v_box_name, p_actor);
    return jsonb_build_object('account', a.label, 'kind', p_kind, 'funded', true, 'box', v_box_name, 'moved', v_box <> a.box_id);
  end if;

  v_gap := v_need - v_pool;
  select * into v_card from gift_cards
    where account_id is null and status='new'
      and not exists (select 1 from public.card_redeem_jobs crj where crj.card_id = gift_cards.id and crj.status in ('requested','running'))
      and remaining > 0 and (v_maxcard is null or face_value <= v_maxcard) and face_value >= v_gap
    order by face_value asc, created_at limit 1;
  if not found then
    select * into v_card from gift_cards
      where account_id is null and status='new'
        and not exists (select 1 from public.card_redeem_jobs crj where crj.card_id = gift_cards.id and crj.status in ('requested','running'))
        and remaining > 0 and (v_maxcard is null or face_value <= v_maxcard)
      order by face_value desc, created_at limit 1;
  end if;
  if not found then
    if nullif(o.metadata->>'unfunded_since','')::timestamptz <= now() - interval '1 hour' then
      update public.orders set status='issue', buyer_account_id=a.id, box_id=v_box,
        issue_reason='No gift card within this account''s tier limit to fund this order.', auto_order_at=null where id=o.id;
      return jsonb_build_object('account', a.label, 'kind', p_kind, 'funded', false, 'error', 'no_card_escalated');
    end if;
    update public.orders set status='pending', buyer_account_id=null, box_id=null,
      run_note='No gift card on hand to fund — waiting for funding', issue_reason=null, auto_order_at=now(),
      metadata = jsonb_set(coalesce(metadata,'{}'::jsonb), '{unfunded_since}',
                   to_jsonb(coalesce(nullif(o.metadata->>'unfunded_since',''), now()::text)))
    where id=o.id;
    return jsonb_build_object('account', a.label, 'kind', p_kind, 'funded', false, 'error', 'no_card_waiting');
  end if;
  v_tail := right(v_card.code,4);

  update public.orders set status='funding', buyer_account_id=a.id, box_id=v_box, claimed_at=now(),
    run_kind=p_kind, run_requested_at=null, auto_order_at=null,
    run_note='loading gift card '||v_tail||' onto '||a.label||' to cover the order',
    issue_reason=null, metadata=coalesce(metadata,'{}'::jsonb) - 'place_uncertain' - 'unfunded_since'
  where id=o.id;
  insert into public.card_redeem_jobs (account_id, card_id, box_id, status, actor)
    values (a.id, v_card.id, v_box, 'requested', 'brain:'||coalesce(o.dd_number,''));
  insert into public.order_events (workspace_id, order_id, type, detail, actor)
    values (o.workspace_id, o.id, 'funding',
            'loading '||v_tail||' onto '||a.label||' on '||v_box_name
            ||' (needs ~$'||to_char(v_need,'FM999990.00')||', had $'||to_char(v_pool,'FM999990.00')||')', p_actor);
  return jsonb_build_object('account', a.label, 'kind', p_kind, 'funded', false, 'funding_card', v_tail, 'box', v_box_name, 'moved', v_box <> a.box_id);
end;
$function$;
