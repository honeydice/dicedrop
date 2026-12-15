-- DiceDrop v0.58.0 — GET /api/v1/balance: a client's wallet and credits, for its own dashboard (DiceOps).
--   funds            the client's balance (last client_ledger row)
--   credits          order credits left, less those held by orders being bought right now
--   credits_reserved credits held by orders being bought right now
--   pending_cost     expected cost of orders waiting to be bought (pending / funding / ordering)
--   pending_orders   how many orders that is
create or replace function public.dd_api_balance(p_key text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  k public.api_keys%rowtype;
  v_held int;
begin
  k := public.dd_api_auth(p_key);
  select count(*) into v_held from public.orders x where x.workspace_id = k.workspace_id and x.status in ('funding', 'ordering');
  return jsonb_build_object(
    'funds', coalesce((select balance_after from public.client_ledger where workspace_id = k.workspace_id order by seq desc limit 1), 0),
    'credits', public.dd_credit_balance(k.workspace_id) - v_held,
    'credits_reserved', v_held,
    'pending_cost', coalesce((select sum(coalesce(o.est_cost, 0)) from public.orders o where o.workspace_id = k.workspace_id and o.status in ('pending', 'funding', 'ordering')), 0),
    'pending_orders', (select count(*) from public.orders o where o.workspace_id = k.workspace_id and o.status in ('pending', 'funding', 'ordering')),
    'as_of', now()
  );
end;
$$;
grant execute on function public.dd_api_balance(text) to anon, authenticated;
