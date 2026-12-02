-- Per-role checks for 20261202050000_driver_pay_server_side.sql and
-- 20261202050100_hide_pay_rates_from_crew.sql.
--
-- Always rolls back: the last statement raises DRYRUN-ROLLBACK with the
-- results, so nothing here is kept, including the migrations and the test
-- edits to one booking and one staff row.
--
-- Dry run before applying: send both migration files and this file together,
-- in that order, in one SQL call. After applying: run this file alone.
--
-- Logins are looked up by email. Nothing is created, and no password or
-- token is used; each check sets request.jwt.claims and SET ROLE the way
-- PostgREST does for a signed-in request. The output holds counts, yes/no
-- answers and error codes only. It never prints a pay rate or a price.

create function pg_temp.try_write(stmt text) returns jsonb
language plpgsql as $tw$
declare n int;
begin
  begin
    execute 'with u as (' || stmt || ' returning 1) select count(*) from u' into n;
    raise exception using errcode = 'UNDO1', message = n::text;
  exception
    when sqlstate 'UNDO1' then return to_jsonb(sqlerrm::int);
    when others then return to_jsonb(sqlstate || ' ' || left(sqlerrm, 90));
  end;
end
$tw$;

-- Run one query as a login and return its single number, or the error code.
create function pg_temp.as_login(p_email text, q text) returns jsonb
language plpgsql as $al$
declare
  uid uuid;
  n numeric;
begin
  if p_email is not null then
    select id into uid from auth.users where lower(email) = lower(p_email);
    perform set_config('request.jwt.claims',
      json_build_object('sub', uid, 'email', p_email, 'role', 'authenticated', 'aud', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
  else
    perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
    perform set_config('role', 'anon', true);
  end if;
  begin
    execute q into n;
    perform set_config('role', 'postgres', true);
    perform set_config('request.jwt.claims', '', true);
    return to_jsonb(n);
  exception when others then
    perform set_config('role', 'postgres', true);
    perform set_config('request.jwt.claims', '', true);
    return to_jsonb(sqlstate);
  end;
end
$al$;

create function pg_temp.driver_pay_checks() returns text
language plpgsql as $chk$
declare
  who record;
  r jsonb := '{}'::jsonb;
  one jsonb;
  uid uuid;
  sid uuid;
  n int;
  e numeric;
  b_scn uuid;
  b_other_staff uuid;
  drv_email constant text := '549brr@gmail.com';
  drv_id uuid;
  mech_id uuid;
  rate_rows int;
  base_rows int;
  expected_own numeric;
  scn jsonb := '{}'::jsonb;
  prior_priority int;
begin
  select count(*) into rate_rows from rental.staff where pay_rate is not null;
  select count(*) into base_rows from rental.cars where base_rate is not null;
  select id into drv_id from rental.staff where lower(email) = lower(drv_email) and active;
  select id into mech_id from rental.staff where lower(email) = 'sunbreakerink@gmail.com' and active;

  for who in
    select * from (values
      ('owner_chanceclassics', 'chanceclassics@gmail.com'),
      ('owner_tim',            'tim@2ndchancemotors.com'),
      ('driver',               drv_email),
      ('mechanic',             'sunbreakerink@gmail.com'),
      ('non_crew_login',       'mainevent2004@yahoo.com'),
      ('anon',                 null)
    ) v(label, email)
  loop
    one := '{}'::jsonb;
    sid := null; expected_own := null;
    if who.email is not null then
      select id into sid from rental.staff where active and lower(email) = lower(who.email) limit 1;
      if sid is not null then
        select coalesce(sum(b.pay_tier * s.pay_rate), 0) into expected_own
          from rental.bookings b join rental.staff s on s.id = b.driver_id
         where b.driver_id = sid and b.pay_tier > 0 and b.status is distinct from 'cancelled'
           and s.pay_rate > 0;
      end if;
    end if;

    one := one || jsonb_build_object(
      -- staff and cars through the session views
      'staff_view_rows',            pg_temp.as_login(who.email, 'select count(*) from rental.staff_for_session'),
      'staff_view_pay_rates_shown', pg_temp.as_login(who.email, 'select count(pay_rate) from rental.staff_for_session'),
      'cars_view_rows',             pg_temp.as_login(who.email, 'select count(*) from rental.cars_for_session'),
      'cars_view_base_rates_shown', pg_temp.as_login(who.email, 'select count(base_rate) from rental.cars_for_session'),
      -- the tables themselves (after step 2: rates are unreadable, select * is refused)
      'staff_table_pay_rate',       pg_temp.as_login(who.email, 'select count(pay_rate) from rental.staff'),
      'staff_table_star',           pg_temp.as_login(who.email, 'select count(*) from (select * from rental.staff) x'),
      'staff_table_safe_columns',   pg_temp.as_login(who.email, 'select count(id) + count(name) + count(email) + count(priority) + count(pulls_trailer) from rental.staff'),
      'cars_table_base_rate',       pg_temp.as_login(who.email, 'select count(base_rate) from rental.cars'),
      'cars_table_star',            pg_temp.as_login(who.email, 'select count(*) from (select * from rental.cars) x'),
      'cars_table_safe_columns',    pg_temp.as_login(who.email, 'select count(id) + count(name) + count(photo_url) from rental.cars'),
      -- pay
      'my_pay_rows',                pg_temp.as_login(who.email, 'select count(*) from rental.my_booking_pay'),
      'my_pay_rows_on_someone_elses_job', pg_temp.as_login(who.email, format(
        'select count(*) from rental.my_booking_pay p join rental.bookings_for_session v on v.id = p.booking_id where v.driver_id is not null and v.driver_id is distinct from %L::uuid', sid)),
      'my_pay_on_cancelled',        pg_temp.as_login(who.email,
        'select count(*) from rental.my_booking_pay p join rental.bookings_for_session v on v.id = p.booking_id where v.status = ''cancelled'''),
      -- the garage's other reads still behave
      'bookings_view_rows',         pg_temp.as_login(who.email, 'select count(*) from rental.bookings_for_session'),
      'bookings_view_rows_with_total', pg_temp.as_login(who.email, 'select count(*) from rental.bookings_for_session where total_usd is not null')
    );
    if sid is not null and who.label = 'driver' then
      one := one || jsonb_build_object(
        'own_pay_sum_matches_tier_x_my_rate', (pg_temp.as_login(who.email, format(
          'select coalesce(sum(p.pay_usd), 0) from rental.my_booking_pay p join rental.bookings_for_session v on v.id = p.booking_id where v.driver_id = %L::uuid', sid)) = to_jsonb(expected_own)),
        'expected_own_pay_is_not_zero', expected_own > 0);
    end if;
    if who.label like 'owner%' then
      one := one || jsonb_build_object(
        'owner_staff_view_shows_every_rate', (pg_temp.as_login(who.email, 'select count(pay_rate) from rental.staff_for_session') = to_jsonb(rate_rows)),
        'owner_cars_view_shows_every_base_rate', (pg_temp.as_login(who.email, 'select count(base_rate) from rental.cars_for_session') = to_jsonb(base_rows)));
    end if;
    r := r || jsonb_build_object(who.label, one);
  end loop;

  -- Writes. The owner can still edit rates; a driver cannot. The test value is
  -- a constant, as the garage's save sets one; the edit is undone at once.
  for who in
    select * from (values ('owner_chanceclassics', 'chanceclassics@gmail.com'), ('driver', drv_email), ('mechanic', 'sunbreakerink@gmail.com')) v(label, email)
  loop
    one := r -> who.label;
    select id into uid from auth.users where lower(email) = lower(who.email);
    perform set_config('request.jwt.claims',
      json_build_object('sub', uid, 'email', who.email, 'role', 'authenticated', 'aud', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
    one := one || jsonb_build_object(
      'write_staff_pay_rate', pg_temp.try_write(format('update rental.staff set pay_rate = 12345 where id = %L', drv_id)),
      'write_staff_priority', pg_temp.try_write(format('update rental.staff set priority = priority where id = %L', drv_id)),
      'write_car_base_rate',  pg_temp.try_write('update rental.cars set base_rate = 12345 where id = (select id from rental.cars order by id limit 1)'));
    perform set_config('role', 'postgres', true);
    perform set_config('request.jwt.claims', '', true);
    r := r || jsonb_build_object(who.label, one);
  end loop;

  -- Offer scenarios on one open booking, edited as postgres inside this
  -- rollback. The driver must be in the rotation for an offer to count.
  select id into b_scn from rental.bookings
   where driver_id is null and status is distinct from 'cancelled' order by event_date desc nulls last limit 1;
  select id into b_other_staff from rental.staff where active and id is distinct from drv_id and id is distinct from mech_id
    and lower(email) <> lower(drv_email) order by created_at limit 1;
  if b_scn is null or drv_id is null then
    scn := jsonb_build_object('skipped', 'no open booking or no driver login to test with');
  else
    select priority into prior_priority from rental.staff where id = drv_id;
    update rental.staff set priority = coalesce(priority, 99), pulls_trailer = true where id = drv_id;
    update rental.bookings set pay_tier = 3, driver_id = null, offer_rank = 1, open_to_all = false,
           passed_by = '{}'::uuid[], needs_trailer = false, status = 'confirmed' where id = b_scn;

    scn := scn || jsonb_build_object(
      'offer_visible_to_driver_in_rotation', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)),
      'offer_pay_matches_tier_x_rate', (pg_temp.as_login(drv_email, format('select pay_usd from rental.my_booking_pay where booking_id = %L', b_scn))
          = to_jsonb((select 3 * pay_rate from rental.staff where id = drv_id))),
      'offer_visible_to_mechanic', pg_temp.as_login('sunbreakerink@gmail.com', format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)),
      'offer_visible_to_owner_view', pg_temp.as_login('chanceclassics@gmail.com', format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)),
      'offer_visible_to_non_crew', pg_temp.as_login('mainevent2004@yahoo.com', format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)),
      'offer_visible_to_anon', pg_temp.as_login(null, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));

    update rental.bookings set passed_by = array[drv_id] where id = b_scn;
    scn := scn || jsonb_build_object('offer_after_driver_passed', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));

    update rental.bookings set passed_by = '{}'::uuid[], offer_rank = null, open_to_all = false where id = b_scn;
    scn := scn || jsonb_build_object('not_offered_yet', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));

    update rental.bookings set offer_rank = null, open_to_all = true where id = b_scn;
    scn := scn || jsonb_build_object('open_to_all_offer', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));

    update rental.staff set pulls_trailer = false where id = drv_id;
    update rental.bookings set needs_trailer = true where id = b_scn;
    scn := scn || jsonb_build_object('trailer_job_non_trailer_driver', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));
    update rental.staff set pulls_trailer = true where id = drv_id;
    update rental.bookings set needs_trailer = false where id = b_scn;

    if b_other_staff is not null then
      update rental.bookings set driver_id = b_other_staff, offer_rank = null, open_to_all = false where id = b_scn;
      scn := scn || jsonb_build_object('job_assigned_to_another_driver', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));
    end if;

    update rental.bookings set driver_id = drv_id, offer_rank = null, open_to_all = false where id = b_scn;
    scn := scn || jsonb_build_object('job_assigned_to_driver', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));

    update rental.bookings set status = 'cancelled' where id = b_scn;
    scn := scn || jsonb_build_object('assigned_but_cancelled', pg_temp.as_login(drv_email, format('select count(*) from rental.my_booking_pay where booking_id = %L', b_scn)));
  end if;
  r := r || jsonb_build_object('offer_scenarios', scn);

  -- service_role (edge functions, public site) still reads the tables.
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  perform set_config('role', 'service_role', true);
  one := '{}'::jsonb;
  select count(pay_rate) into n from rental.staff; one := one || jsonb_build_object('staff_pay_rates_readable', n = rate_rows);
  select count(base_rate) into n from rental.cars; one := one || jsonb_build_object('cars_base_rates_readable', n = base_rows);
  begin perform 1 from rental.my_booking_pay limit 1; one := one || jsonb_build_object('can_read_views', true);
  exception when others then one := one || jsonb_build_object('can_read_views', sqlstate); end;
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  r := r || jsonb_build_object('service_role', one);

  -- Grants on the new views, from the catalog.
  r := r || jsonb_build_object('view_grants', (
    select jsonb_object_agg(c.relname, (
      select coalesce(jsonb_agg(distinct a.grantee || ':' || a.privilege_type order by a.grantee || ':' || a.privilege_type), '[]'::jsonb)
      from information_schema.role_table_grants a
      where a.table_schema = 'rental' and a.table_name = c.relname and a.grantee not in ('postgres')))
    from pg_class c
    where c.relnamespace = 'rental'::regnamespace
      and c.relname in ('my_booking_pay', 'staff_for_session', 'cars_for_session')));
  r := r || jsonb_build_object('pay_rate_column_grants_to_logins', (
    select coalesce(jsonb_agg(distinct a.grantee || ' ' || a.table_name || '.' || a.column_name), '[]'::jsonb)
    from information_schema.column_privileges a
    where a.table_schema = 'rental' and a.privilege_type = 'SELECT'
      and a.grantee in ('anon', 'authenticated', 'public')
      and ((a.table_name = 'staff' and a.column_name = 'pay_rate') or (a.table_name = 'cars' and a.column_name = 'base_rate'))));
  return r::text;
end
$chk$;

do $dry$
begin
  raise exception 'DRYRUN-ROLLBACK %', pg_temp.driver_pay_checks();
end
$dry$;
