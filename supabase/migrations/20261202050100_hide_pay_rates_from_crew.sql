-- Driver pay is worked out on the server. Step 2 of 2: HIDE the rates.
--
-- NOT APPLIED. Do not run this from a deploy. Apply it by hand in project
-- ldhmwuhhejaabsvcyzdo ONLY AFTER:
--   1. 20261202050000_driver_pay_server_side.sql is applied, and
--   2. the garage from the same PR is deployed (it reads staff_for_session,
--      cars_for_session and my_booking_pay), and
--   3. send-notification from the same PR is deployed (it works out the
--      "You'd earn" line of an offer email on the server).
-- Undo: supabase/rollback/20261202050100_hide_pay_rates_from_crew_rollback.sql.
--
-- After this file a signed-in login, the owner included, can no longer read
-- rental.staff.pay_rate or rental.cars.base_rate straight from the tables:
-- SELECT on those two columns is revoked from authenticated, and a plain
-- select * on either table is refused. The owner still gets both numbers
-- through staff_for_session and cars_for_session, which fill them in for
-- rental.is_admin() only. Everyone else gets null there.
--
-- Why a column revoke is not enough on its own: authenticated and the owner
-- are the same database role, so the owner needs the view. Why the table
-- grant has to be rebuilt: a table-level SELECT covers every column, so
-- revoking one column does nothing until the table-level grant is gone.
--
-- Writes are not touched. The owner still inserts and updates rental.staff
-- (including pay_rate) and rental.cars through the table. RLS (write_staff,
-- write_cars: rental.is_admin()) is unchanged. UPDATE ... WHERE id = x only
-- needs SELECT on id, which stays.
--
-- Not affected: service_role (edge functions, public site, Stripe webhook),
-- the security-definer functions public.sync_classics_week_priorities and
-- dealer.vin_places, and the check-in policies, which read staff.id, email
-- and driver_id only.
--
-- Costs: select * from rental.staff or rental.cars now fails for logins. A
-- column added to either table later is not readable by logins until it is
-- granted here and added to the view.

do $$
begin
  if to_regclass('rental.staff_for_session') is null
     or to_regclass('rental.cars_for_session') is null
     or to_regclass('rental.my_booking_pay') is null then
    raise exception
      'staff_for_session, cars_for_session or my_booking_pay is missing. Apply 20261202050000_driver_pay_server_side.sql first.';
  end if;
end;
$$;

do $$
declare
  t record;
  col record;
  safe_list text;
begin
  for t in
    select * from (values
      ('staff', 'pay_rate'),
      ('cars',  'base_rate')
    ) v(table_name, hidden_col)
  loop
    -- A table-level SELECT hides nothing; take it away, then clear any
    -- column-level grant that survived, then grant every column but one.
    execute format('revoke select on table rental.%I from authenticated, anon', t.table_name);
    safe_list := '';
    for col in
      select column_name
      from information_schema.columns
      where table_schema = 'rental' and table_name = t.table_name
      order by ordinal_position
    loop
      execute format('revoke select (%I) on table rental.%I from authenticated, anon', col.column_name, t.table_name);
      if col.column_name = t.hidden_col then
        continue;
      end if;
      if safe_list <> '' then
        safe_list := safe_list || ', ';
      end if;
      safe_list := safe_list || format('%I', col.column_name);
    end loop;
    execute format('grant select (%s) on table rental.%I to authenticated', safe_list, t.table_name);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
