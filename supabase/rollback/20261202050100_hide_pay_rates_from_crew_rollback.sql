-- Rollback for supabase/migrations/20261202050100_hide_pay_rates_from_crew.sql.
--
-- NOT APPLIED. Run by hand in ldhmwuhhejaabsvcyzdo only if hiding the rates
-- breaks the garage and Tim agrees. It lets every Classics login read
-- rental.staff.pay_rate and rental.cars.base_rate from the tables again.
-- Prefer fixing forward. Safe to run any time; the views from step 1 stay.
--
-- Puts back the table-level SELECT for authenticated that the lockdown
-- (20261202040000) left in place. anon stays without access.

do $$
declare
  t text;
  col record;
begin
  foreach t in array array['staff', 'cars'] loop
    for col in
      select column_name
      from information_schema.columns
      where table_schema = 'rental' and table_name = t
    loop
      execute format('revoke select (%I) on table rental.%I from authenticated', col.column_name, t);
    end loop;
    execute format('grant select on table rental.%I to authenticated', t);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
