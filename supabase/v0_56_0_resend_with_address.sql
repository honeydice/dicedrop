-- DiceDrop v0.56.0 — an order sent again takes the address it is sent with.
-- DiceOps lets staff fix an order's ship-to address and resend it. The "sent again"
-- path in dd_api_create_order re-queued the same DiceDrop order but kept the old
-- address. Now it takes the name / lines / city / state / zip / country / phone
-- from the new send (blank fields keep what was there). Patches the live function
-- in place, adding only these lines.
do $patch$
declare
  d text := pg_get_functiondef('public.dd_api_create_order'::regproc);
  anchor text := $a$        buy_url = coalesce(nullif(p_order ->> 'buy_url', ''), buy_url)
      where id = o.id$a$;
begin
  if position('ship_line1 = coalesce(nullif(p_order ->> ''ship_line1''' in d) > 0 then
    return; -- already patched
  end if;
  if position(anchor in d) = 0 then
    raise exception 'dd_api_create_order changed; anchor not found';
  end if;
  d := replace(d, anchor, $b$        buy_url = coalesce(nullif(p_order ->> 'buy_url', ''), buy_url),
        ship_name = coalesce(nullif(p_order ->> 'ship_name', ''), ship_name),
        ship_line1 = coalesce(nullif(p_order ->> 'ship_line1', ''), ship_line1),
        ship_line2 = case when p_order ? 'ship_line1' then nullif(p_order ->> 'ship_line2', '') else ship_line2 end,
        ship_city = coalesce(nullif(p_order ->> 'ship_city', ''), ship_city),
        ship_state = coalesce(upper(nullif(p_order ->> 'ship_state', '')), ship_state),
        ship_postal = coalesce(nullif(p_order ->> 'ship_postal', ''), ship_postal),
        ship_country = coalesce(upper(nullif(p_order ->> 'ship_country', '')), ship_country),
        ship_phone = coalesce(nullif(p_order ->> 'ship_phone', ''), ship_phone)
      where id = o.id$b$);
  execute d;
end
$patch$;
