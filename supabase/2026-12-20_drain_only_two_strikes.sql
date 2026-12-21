-- Applied live 2026-12-20. Drain-only accounts, auto-drain on a quick Amazon cancel, and the two-failed-tries rest.
alter table public.buyer_accounts
  add column if not exists drain_only boolean not null default false,
  add column if not exists drain_at timestamptz,
  add column if not exists drain_reason text;

create or replace function public.dd_drain_on_quick_cancel_tg() returns trigger language plpgsql security definer set search_path to 'public' as $fn$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled'
     and new.buyer_account_id is not null and new.placed_at is not null
     and now() - new.placed_at < interval '60 minutes'
     and (coalesce(new.issue_reason,'') ilike 'cancelled by amazon%' or coalesce(new.run_note,'') ilike 'cancelled by amazon%') then
    update public.buyer_accounts set drain_only = true, drain_at = now(),
      drain_reason = 'Amazon cancelled ' || coalesce(new.dd_number,'an order') || ' minutes after it was placed'
    where id = new.buyer_account_id and not drain_only;
  end if;
  return new;
end $fn$;
drop trigger if exists dd_drain_on_quick_cancel on public.orders;
create trigger dd_drain_on_quick_cancel after update of status on public.orders for each row execute function public.dd_drain_on_quick_cancel_tg();
-- dd_dispatch_order was patched in place (markers dd_drain_only, dd_two_strikes); dd_ops_accounts now returns drain_only, drain_reason.
