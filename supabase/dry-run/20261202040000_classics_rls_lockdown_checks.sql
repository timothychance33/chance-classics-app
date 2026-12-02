-- Per-role checks for 20261202040000_classics_rls_lockdown.sql.
--
-- Always rolls back: the last statement raises DRYRUN-ROLLBACK with the
-- results, so nothing here is kept, including the test writes.
--
-- Dry run before applying: send the migration file and this file together
-- in one SQL call. The migration is undone by the same rollback.
-- After applying: run this file alone.
--
-- Logins are looked up by email. Nothing is created, and no password or
-- token is used; each check sets request.jwt.claims and SET ROLE the way
-- PostgREST does for a signed-in request.

create function pg_temp.try_write(stmt text) returns jsonb
language plpgsql as $tw$
declare n int;
begin
  begin
    execute 'with u as (' || stmt || ' returning 1) select count(*) from u' into n;
    -- Undo this one write right away so the next check starts clean.
    raise exception using errcode = 'UNDO1', message = n::text;
  exception
    when sqlstate 'UNDO1' then return to_jsonb(sqlerrm::int);
    when others then return to_jsonb(sqlstate || ' ' || left(sqlerrm, 90));
  end;
end
$tw$;

create function pg_temp.classics_rls_checks() returns text
language plpgsql as $chk$
declare
  who record;
  r jsonb := '{}'::jsonb;
  one jsonb;
  uid uuid;
  sid uuid;
  n int;
  b_open uuid;
  b_mine uuid;
  b_other uuid;
  t_id uuid;
  ok boolean;
begin
  select id into b_open from rental.bookings
   where driver_id is null and status is distinct from 'cancelled' order by event_date desc nulls last limit 1;
  select id into t_id from rental.booking_prep_tasks order by id limit 1;

  for who in
    select * from (values
      ('admin',            'chanceclassics@gmail.com'),
      ('driver',           '549brr@gmail.com'),
      ('mechanic',         'sunbreakerink@gmail.com'),
      ('shop_customer',    'mainevent2004@yahoo.com'),
      ('shop_owner_login', 'tim@2ndchancemotors.com'),
      ('anon',             null)
    ) v(label, email)
  loop
    one := '{}'::jsonb;
    uid := null; sid := null; b_mine := null; b_other := null;
    if who.email is not null then
      select id into uid from auth.users where lower(email) = lower(who.email);
      select id into sid from rental.staff where active and lower(email) = lower(who.email) limit 1;
      if sid is not null then
        select id into b_mine from rental.bookings where driver_id = sid order by event_date desc nulls last limit 1;
      end if;
      select id into b_other from rental.bookings
       where driver_id is not null and driver_id is distinct from sid order by event_date desc nulls last limit 1;
      perform set_config('request.jwt.claims',
        json_build_object('sub', uid, 'email', who.email, 'role', 'authenticated', 'aud', 'authenticated')::text, true);
      perform set_config('role', 'authenticated', true);
    else
      select id into b_other from rental.bookings where driver_id is not null limit 1;
      perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
      perform set_config('role', 'anon', true);
    end if;

    -- Reads
    begin select count(*) into n from rental.bookings_for_session; one := one || jsonb_build_object('read_bookings_view', n);
    exception when others then one := one || jsonb_build_object('read_bookings_view', sqlstate); end;
    begin select count(*) into n from rental.bookings_for_session where total_usd is not null; one := one || jsonb_build_object('view_rows_with_total_usd', n);
    exception when others then one := one || jsonb_build_object('view_rows_with_total_usd', sqlstate); end;
    begin select count(*) into n from rental.staff; one := one || jsonb_build_object('read_staff', n);
    exception when others then one := one || jsonb_build_object('read_staff', sqlstate); end;
    begin select count(*) into n from rental.cars; one := one || jsonb_build_object('read_cars', n);
    exception when others then one := one || jsonb_build_object('read_cars', sqlstate); end;
    begin select count(*) into n from rental.booking_prep_tasks; one := one || jsonb_build_object('read_prep', n);
    exception when others then one := one || jsonb_build_object('read_prep', sqlstate); end;
    begin select count(*) into n from rental.car_prep_templates; one := one || jsonb_build_object('read_templates', n);
    exception when others then one := one || jsonb_build_object('read_templates', sqlstate); end;
    begin select count(*) into n from rental.car_checkins; one := one || jsonb_build_object('read_checkins', n);
    exception when others then one := one || jsonb_build_object('read_checkins', sqlstate); end;
    begin select count(*) into n from rental.car_issues; one := one || jsonb_build_object('read_issues', n);
    exception when others then one := one || jsonb_build_object('read_issues', sqlstate); end;
    begin select count(*) into n from rental.car_checkin_photos; one := one || jsonb_build_object('read_checkin_photos', n);
    exception when others then one := one || jsonb_build_object('read_checkin_photos', sqlstate); end;
    begin select count(*) into n from rental.profiles; one := one || jsonb_build_object('read_profiles', n);
    exception when others then one := one || jsonb_build_object('read_profiles', sqlstate); end;
    begin select count(*) into n from rental.quote_requests; one := one || jsonb_build_object('read_quotes', n);
    exception when others then one := one || jsonb_build_object('read_quotes', sqlstate); end;
    begin select count(*) into n from rental.booking_charges; one := one || jsonb_build_object('read_charges', n);
    exception when others then one := one || jsonb_build_object('read_charges', sqlstate); end;
    begin select count(*) into n from rental.bookings where id is not null; one := one || jsonb_build_object('read_bookings_ids', n);
    exception when others then one := one || jsonb_build_object('read_bookings_ids', sqlstate); end;
    begin select count(*) into n from storage.objects where bucket_id = 'car-checkins'; one := one || jsonb_build_object('read_checkin_files', n);
    exception when others then one := one || jsonb_build_object('read_checkin_files', sqlstate); end;

    -- Writes. try_write undoes each one as soon as it is counted.
    one := one || jsonb_build_object(
      'write_through_view', pg_temp.try_write(format('update rental.bookings_for_session set customer_name = customer_name where id = %L', b_open)),
      'pass_open_offer', pg_temp.try_write(format('update rental.bookings set offer_warned = not coalesce(offer_warned, false) where id = %L', b_open)),
      'edit_booking_time', pg_temp.try_write(format('update rental.bookings set start_time = start_time + interval ''1 minute'' where id = %L', b_open)),
      'self_assign_open', pg_temp.try_write(format('update rental.bookings set driver_id = coalesce(%L::uuid, driver_id) where id = %L', sid, b_open)),
      'release_someone_elses', pg_temp.try_write(format('update rental.bookings set release_requested = not coalesce(release_requested, false) where id = %L', b_other)),
      'tick_prep', pg_temp.try_write(format('update rental.booking_prep_tasks set done = not coalesce(done, false) where id = %L', t_id)),
      'rename_prep', pg_temp.try_write(format('update rental.booking_prep_tasks set task = task || '' '' where id = %L', t_id)),
      'edit_car', pg_temp.try_write('update rental.cars set notes = coalesce(notes, '''') where id = (select id from rental.cars order by id limit 1)'),
      'self_make_admin', pg_temp.try_write(format('update rental.profiles set role = ''driver,admin'' where id = %L', uid)),
      'clear_must_change_pw', pg_temp.try_write(format('update rental.profiles set must_change_pw = must_change_pw where id = %L', uid))
    );
    if b_mine is not null then
      one := one || jsonb_build_object(
        'release_own', pg_temp.try_write(format('update rental.bookings set release_requested = not coalesce(release_requested, false) where id = %L', b_mine)),
        'edit_own_booking_time', pg_temp.try_write(format('update rental.bookings set start_time = start_time + interval ''1 minute'' where id = %L', b_mine)));
    end if;
    begin select rental.is_admin() into ok; one := one || jsonb_build_object('is_admin_after', ok);
    exception when others then one := one || jsonb_build_object('is_admin_after', sqlstate); end;

    perform set_config('role', 'postgres', true);
    perform set_config('request.jwt.claims', '', true);
    r := r || jsonb_build_object(who.label, one);
  end loop;
  -- service_role (edge functions, the public site, Stripe webhook).
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  perform set_config('role', 'service_role', true);
  one := '{}'::jsonb;
  select count(*) into n from rental.bookings; one := one || jsonb_build_object('read_bookings', n);
  select count(*) into n from rental.bookings where total_usd is not null; one := one || jsonb_build_object('rows_with_total_usd', n);
  one := one || jsonb_build_object(
    'edit_booking_time', pg_temp.try_write(format('update rental.bookings set start_time = start_time + interval ''1 minute'' where id = %L', b_open)),
    'edit_profile_role', pg_temp.try_write('update rental.profiles set role = role where id = (select id from rental.profiles order by id limit 1)'));
  select count(*) into n from rental.driver_weekly_digest_sends; one := one || jsonb_build_object('read_digest_log', n);
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
  r := r || jsonb_build_object('service_role', one);
  return r::text;
end
$chk$;

do $dry$
begin
  raise exception 'DRYRUN-ROLLBACK %', pg_temp.classics_rls_checks();
end
$dry$;
