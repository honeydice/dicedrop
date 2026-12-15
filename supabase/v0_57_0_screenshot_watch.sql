-- DiceDrop v0.57.0 — no order goes without its screenshot unnoticed.
-- An order placed on Amazon with no screenshot (ordered / shipped / delivered picture) is looked at again every
-- minute for 15 minutes (the account's check is re-requested). Still none after 15 minutes: the order gets
-- metadata.no_screenshot_at, shown to the operator as a "no screenshot" chip next to its status and counted in
-- the attention badge. The order's status is never touched. A picture arriving later clears the flag.
-- Adds a function, a cron job, and two lines to dd_ops_orders / dd_ops_attention_count.

create or replace function public.dd_screenshot_watch()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  n int := 0;
begin
  -- A picture came in: the flag goes.
  update public.orders o set metadata = o.metadata - 'no_screenshot_at'
  where o.metadata ? 'no_screenshot_at'
    and exists (select 1 from public.order_proofs p where p.order_id = o.id
                and p.kind in ('ordered', 'shipped', 'delivered')
                and p.taken_at >= coalesce(o.placed_at, o.created_at) - interval '1 minute');

  -- Within 15 minutes of placing: ask the account to look again, at most once a minute,
  -- and only when the account is free and not on hold.
  with need as (
    select o.id, o.buyer_account_id
    from public.orders o
    where o.status in ('ordered', 'shipped', 'delivered') and o.amazon_order_id is not null
      and o.placed_at <= now() - interval '60 seconds' and o.placed_at > now() - interval '15 minutes'
      and o.buyer_account_id is not null
      and not exists (select 1 from public.order_proofs p where p.order_id = o.id
                      and p.kind in ('ordered', 'shipped', 'delivered') and p.taken_at >= o.placed_at - interval '1 minute')
  ), asked as (
    update public.buyer_accounts a set tracking_requested_at = now()
    where a.id in (select buyer_account_id from need)
      and a.tracking_requested_at is null
      and a.hold_reason is null and a.box_id is not null
      and (a.in_use_until is null or a.in_use_until < now())
      and (a.last_tracking_check_at is null or a.last_tracking_check_at < now() - interval '60 seconds')
    returning a.id
  )
  update public.orders o set metadata = coalesce(o.metadata, '{}'::jsonb)
    || jsonb_build_object('screenshot_retries', coalesce((o.metadata ->> 'screenshot_retries')::int, 0) + 1)
  from need where o.id = need.id and need.buyer_account_id in (select id from asked);
  get diagnostics n = row_count;

  -- 15 minutes and still no picture: flag it for the operator. Status stays as it is.
  update public.orders o set metadata = coalesce(o.metadata, '{}'::jsonb) || jsonb_build_object('no_screenshot_at', now())
  where o.status in ('ordered', 'shipped', 'delivered') and o.amazon_order_id is not null
    and o.placed_at <= now() - interval '15 minutes' and o.placed_at > now() - interval '3 days'
    and not (coalesce(o.metadata, '{}'::jsonb) ? 'no_screenshot_at')
    and not exists (select 1 from public.order_proofs p where p.order_id = o.id
                    and p.kind in ('ordered', 'shipped', 'delivered') and p.taken_at >= o.placed_at - interval '1 minute');

  return n;
end;
$$;

do $patch$
declare d text;
begin
  -- dd_ops_orders: send the flag to the console.
  d := pg_get_functiondef('public.dd_ops_orders(uuid)'::regprocedure);
  if position('no_screenshot_at' in d) = 0 then
    if (length(d) - length(replace(d, 'o.needs_attention, o.attention_reason' || chr(10), ''))) / length('o.needs_attention, o.attention_reason' || chr(10)) <> 1 then
      raise exception 'dd_ops_orders changed; anchor not unique';
    end if;
    d := replace(d, 'o.needs_attention, o.attention_reason' || chr(10),
                 'o.needs_attention, o.attention_reason, o.metadata ->> ''no_screenshot_at'' as no_screenshot_at' || chr(10));
    execute d;
  end if;

  -- dd_ops_attention_count: a no-screenshot order counts toward the operator's badge.
  d := pg_get_functiondef('public.dd_ops_attention_count()'::regprocedure);
  if position('no_screenshot_at' in d) = 0 then
    if position('where needs_attention and hidden_at is null' in d) = 0 then
      raise exception 'dd_ops_attention_count changed; anchor not found';
    end if;
    d := replace(d, 'where needs_attention and hidden_at is null',
                 'where (needs_attention or coalesce(metadata, ''{}''::jsonb) ? ''no_screenshot_at'') and hidden_at is null');
    execute d;
  end if;
end
$patch$;

select cron.unschedule('dicedrop-screenshot-watch') where exists (select 1 from cron.job where jobname = 'dicedrop-screenshot-watch');
select cron.schedule('dicedrop-screenshot-watch', '* * * * *', 'select public.dd_screenshot_watch()');
