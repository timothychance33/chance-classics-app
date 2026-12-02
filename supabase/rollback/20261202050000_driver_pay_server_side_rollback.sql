-- Rollback for supabase/migrations/20261202050000_driver_pay_server_side.sql.
--
-- NOT APPLIED. Run by hand in ldhmwuhhejaabsvcyzdo only if the new views
-- cause trouble. Drops the three views. Nothing else changed in step 1.
--
-- If step 2 (20261202050100) is applied, run its rollback FIRST. Otherwise
-- the garage built for these views cannot read staff or cars, and neither
-- can the garage that is live today (it reads the tables directly and
-- selects pay_rate and base_rate).
--
-- The garage and send-notification from the same PR fall back to the tables
-- when a view is missing, and show no pay lines until the view is back.

do $$
begin
  if has_column_privilege('authenticated', 'rental.staff', 'pay_rate', 'select') is not true
     or has_column_privilege('authenticated', 'rental.cars', 'base_rate', 'select') is not true then
    raise exception
      'Step 2 is still applied. Run supabase/rollback/20261202050100_hide_pay_rates_from_crew_rollback.sql first.';
  end if;
end;
$$;

drop view if exists rental.my_booking_pay;
drop view if exists rental.staff_for_session;
drop view if exists rental.cars_for_session;

notify pgrst, 'reload schema';
