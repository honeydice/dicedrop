-- DiceDrop v0.56.1 — an order a check reads on Amazon is confirmed, picture or not.
-- The client (DiceOps) hears "ordered" once confirmed_at is set, and confirmed_at was only set when an
-- "ordered" screenshot was saved. A check that opened the order in Your Orders and read it, but came back
-- without a picture (DD-100195, 2026-12-14), left the order "ordering" for the client forever: no webhook,
-- no screenshot. Now a check that sees the order (not unseen, not missing) on an order with an Amazon number
-- confirms it; the order.ordered webhook follows from dd_queue_order_event. The screenshot still comes with
-- the next check that takes one. Adds lines only; patches the live function in place.
do $patch$
declare
  d text := pg_get_functiondef('public.dd_worker_tracking_report(text,uuid,jsonb)'::regprocedure);
  anchor text := $a$  if nullif(p ->> 'screenshot', '') is not null and (v_changed or v_first) then
    insert into public.order_proofs (order_id, kind, note, image, actor)$a$;
begin
  if position('dd_confirm_on_read' in d) > 0 then
    return; -- already patched
  end if;
  if position(anchor in d) = 0 then
    raise exception 'dd_worker_tracking_report changed; anchor not found';
  end if;
  d := replace(d, anchor, $b$  /* dd_confirm_on_read: the check saw this order on Amazon, so the client hears "ordered" now, even without a picture. */
  if v_state in ('ordered', 'shipped', 'delivered') and v_new in ('ordered', 'shipped', 'delivered')
     and not coalesce((p ->> 'unseen')::boolean, false) and not coalesce((p ->> 'missing')::boolean, false) then
    update public.orders set confirmed_at = now()
    where id = o.id and confirmed_at is null and amazon_order_id is not null;
  end if;

$b$ || anchor);
  execute d;
end
$patch$;

-- DD-100195: read on Amazon as ordered at 2026-12-15 05:20 UTC (113-2607068-5898651). Confirm it so DiceOps hears.
update public.orders set confirmed_at = '2026-12-15 05:20:08+00'
where dd_number = 'DD-100195' and confirmed_at is null and amazon_order_id is not null;
