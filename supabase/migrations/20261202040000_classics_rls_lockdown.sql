-- Lock the Chance Classics rental schema to Classics logins only.
--
-- NOT APPLIED. Do not run this from a deploy. Apply it by hand in project
-- ldhmwuhhejaabsvcyzdo (shared with the Speed Shop and the Motors DMS) only
-- after Tim approves, in one sitting, then run
-- supabase/dry-run/20261202040000_classics_rls_lockdown_checks.sql.
-- Undo: supabase/rollback/20261202040000_classics_rls_lockdown_rollback.sql.
--
-- What was open before this file (checked 2026-12-01 on production, in a
-- rolled-back probe signed in as a Speed Shop customer login):
--   * Every signed-in account in the project (Speed Shop customers and staff,
--     Motors DMS users, any stray sign-up) could read all 79 Classics
--     bookings with customer names, phones and emails through
--     rental.bookings_for_session, plus staff, cars, prep, check-ins.
--   * The same account could UPDATE bookings through the view. The view
--     runs as its owner, so RLS on rental.bookings did not apply.
--   * driver_claim_bookings let any signed-in account update any booking
--     column it holds a grant on (status, driver_id, car_id, times...).
--   * profiles_self_or_admin_write let any signed-in account set its own
--     rental.profiles.role to 'admin'. rental.is_admin() then returned true,
--     which opens every owner-only policy, the money columns in the view,
--     and the admin checks in create-crew-login, send-notification and
--     quote-mileage.
--   * crew_update_prep let any signed-in account edit any prep task column.
--   * The car-checkins bucket was readable by any signed-in account.
--   * anon held table grants (including TRUNCATE) on most rental tables.
--     RLS blocked anon reads, but the grants were not needed.
--
-- Who is who after this file:
--   * Classics admin: rental.is_admin() (rental.profiles.role contains
--     'admin'). Unchanged.
--   * Classics crew (drivers, mechanics, View as Driver/Shop): an ACTIVE
--     rental.staff row whose email matches the signed-in email. This is the
--     same match the check-in policies and the garage already use
--     (myStaffId in index.html). rental.profiles.role alone no longer counts,
--     because rental.handle_new_user gives every new auth user in the
--     project a 'driver' profile, including Speed Shop customers.
--   * Everyone else who is signed in: nothing in rental.
--   * anon: nothing in rental. The public site, Stripe webhook, quote form
--     and every edge function use the service role (site/lib/rental-db.ts,
--     supabase/functions/*). service_role grants are not touched.
--
-- Not changed here: logins, rental.handle_new_user, rental.is_admin, the
-- booking money column grants from 20261117203000, check-in insert rules,
-- service_role, and the Speed Shop / Motors DMS security-definer functions
-- that read rental (public.sync_classics_week_priorities, dealer.vin_places).

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

create or replace function rental.is_crew()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and coalesce(auth.jwt() ->> 'email', '') <> ''
    and exists (
      select 1
      from rental.staff s
      where s.active is true
        and lower(s.email) = lower(auth.jwt() ->> 'email')
    );
$$;

create or replace function rental.my_staff_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id
  from rental.staff s
  where auth.uid() is not null
    and s.active is true
    and coalesce(auth.jwt() ->> 'email', '') <> ''
    and lower(s.email) = lower(auth.jwt() ->> 'email')
  order by s.created_at
  limit 1;
$$;

create or replace function rental.is_classics_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select rental.is_admin() or rental.is_crew();
$$;

revoke all on function rental.is_crew() from public, anon;
revoke all on function rental.my_staff_id() from public, anon;
revoke all on function rental.is_classics_user() from public, anon;
grant execute on function rental.is_crew() to authenticated, service_role;
grant execute on function rental.my_staff_id() to authenticated, service_role;
grant execute on function rental.is_classics_user() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- anon: no rental access at all
-- ---------------------------------------------------------------------------

revoke all on all tables in schema rental from anon;
revoke usage on schema rental from anon;
revoke all on all sequences in schema rental from anon;

-- New rental tables, sequences and functions stop granting anon by default.
-- (These defaults are set for schema rental only, so this revoke sticks.)
alter default privileges for role postgres in schema rental revoke all on tables from anon;
alter default privileges for role postgres in schema rental revoke all on sequences from anon;
alter default privileges for role postgres in schema rental revoke execute on functions from anon;

-- No signed-in role needs TRUNCATE, REFERENCES or TRIGGER on rental tables.
revoke truncate, references, trigger on all tables in schema rental from authenticated;

-- ---------------------------------------------------------------------------
-- rental.profiles: own row only; the only self-edit is clearing must_change_pw
-- ---------------------------------------------------------------------------

drop policy if exists profiles_read on rental.profiles;
drop policy if exists profiles_self_or_admin_write on rental.profiles;

create policy profiles_read on rental.profiles
  for select to authenticated
  using (id = auth.uid() or rental.is_admin());

create policy profiles_self_update on rental.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

revoke insert, update, delete on rental.profiles from authenticated;
grant select on rental.profiles to authenticated;
-- Column grant: role, full_name and id cannot be changed from the browser.
-- create-crew-login sets roles with the service role.
grant update (must_change_pw) on rental.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- rental.staff and rental.cars: Classics logins read; admin writes
-- ---------------------------------------------------------------------------

drop policy if exists read_staff on rental.staff;
drop policy if exists write_staff on rental.staff;
create policy read_staff on rental.staff
  for select to authenticated using (rental.is_classics_user());
create policy write_staff on rental.staff
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
grant select, insert, update, delete on rental.staff to authenticated;

drop policy if exists read_cars on rental.cars;
drop policy if exists write_cars on rental.cars;
create policy read_cars on rental.cars
  for select to authenticated using (rental.is_classics_user());
create policy write_cars on rental.cars
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
grant select, insert, update, delete on rental.cars to authenticated;

drop policy if exists read_car_prep_templates on rental.car_prep_templates;
drop policy if exists write_car_prep_templates on rental.car_prep_templates;
create policy read_car_prep_templates on rental.car_prep_templates
  for select to authenticated using (rental.is_classics_user());
create policy write_car_prep_templates on rental.car_prep_templates
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
grant select, insert, update, delete on rental.car_prep_templates to authenticated;

-- ---------------------------------------------------------------------------
-- rental.booking_prep_tasks: Classics logins read; crew may tick, untick and
-- assign tasks; admin adds and deletes
-- ---------------------------------------------------------------------------

drop policy if exists read_booking_prep_tasks on rental.booking_prep_tasks;
drop policy if exists write_booking_prep_tasks on rental.booking_prep_tasks;
drop policy if exists crew_update_prep on rental.booking_prep_tasks;
create policy read_booking_prep_tasks on rental.booking_prep_tasks
  for select to authenticated using (rental.is_classics_user());
create policy write_booking_prep_tasks on rental.booking_prep_tasks
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
create policy crew_update_prep on rental.booking_prep_tasks
  for update to authenticated using (rental.is_crew()) with check (rental.is_crew());

revoke update on rental.booking_prep_tasks from authenticated;
grant select, insert, delete on rental.booking_prep_tasks to authenticated;
-- The garage only ever updates these three columns (toggleTask, assignTask).
grant update (done, done_at, assigned_to) on rental.booking_prep_tasks to authenticated;

-- ---------------------------------------------------------------------------
-- rental.bookings: Classics logins read (column grants from 20261117203000
-- still hide money and raw notes); admin writes; crew may only pass an
-- offer, move an offer they cannot take, or ask to be released
-- ---------------------------------------------------------------------------

drop policy if exists read_bookings on rental.bookings;
drop policy if exists write_bookings on rental.bookings;
drop policy if exists driver_claim_bookings on rental.bookings;
drop policy if exists crew_offer_bookings on rental.bookings;

create policy read_bookings on rental.bookings
  for select to authenticated using (rental.is_classics_user());
create policy write_bookings on rental.bookings
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
-- Open offers (no driver yet) or the crew member's own booking.
-- Claiming goes through the claim-booking edge function (service role).
create policy crew_offer_bookings on rental.bookings
  for update to authenticated
  using (rental.is_crew() and (driver_id is null or driver_id = rental.my_staff_id()))
  with check (rental.is_crew() and (driver_id is null or driver_id = rental.my_staff_id()));

create or replace function rental.guard_crew_booking_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  crew_cols constant text[] := array[
    'passed_by', 'offer_rank', 'offered_at', 'offer_warned', 'release_requested'
  ];
  -- balance_due_usd is a stored generated column. In a BEFORE trigger NEW
  -- holds NULL for it, so it is left out of the comparison. It is computed
  -- from total_usd and amount_paid_usd, which are still compared.
  skip_cols constant text[] := crew_cols || array['balance_due_usd'];
begin
  -- Only browser logins are limited. service_role (edge functions, the
  -- public site, Stripe) and postgres are not.
  if current_user is distinct from 'authenticated' then
    return new;
  end if;
  if rental.is_admin() then
    return new;
  end if;
  if (to_jsonb(new) - skip_cols) is distinct from (to_jsonb(old) - skip_cols) then
    raise exception 'Crew can only pass an offer or ask to be released'
      using errcode = '42501';
  end if;
  if new.release_requested is distinct from old.release_requested
     and (old.driver_id is null or old.driver_id is distinct from rental.my_staff_id()) then
    raise exception 'Only the assigned driver can ask to be released'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function rental.guard_crew_booking_update() from public, anon;
grant execute on function rental.guard_crew_booking_update() to authenticated, service_role;

-- The 00 prefix makes this run before the other BEFORE UPDATE triggers
-- (they fire in name order), so it only sees the change the login sent,
-- not the status change bookings_confirm_paid may add.
drop trigger if exists bookings_00_guard_crew_update on rental.bookings;
create trigger bookings_00_guard_crew_update
  before update on rental.bookings
  for each row execute function rental.guard_crew_booking_update();

-- ---------------------------------------------------------------------------
-- rental.bookings_for_session: same columns as today, but rows only for
-- Classics logins, and read-only. The view runs as its owner, so before this
-- an UPDATE or DELETE through it skipped rental.bookings RLS.
-- ---------------------------------------------------------------------------

create or replace view rental.bookings_for_session
with (security_barrier = true, security_invoker = false)
as
 SELECT id,
        CASE
            WHEN rental.is_admin() THEN wix_booking_id
            ELSE NULL::text
        END AS wix_booking_id,
    customer_name,
    customer_phone,
    customer_email,
    event_type,
    event_date,
    start_time,
    end_time,
    pickup_location,
    return_location,
    car_id,
    driver_id,
    status,
    source,
        CASE
            WHEN rental.is_admin() THEN notes
            ELSE rental.sanitize_driver_notes(notes)
        END AS notes,
    created_at,
        CASE
            WHEN rental.is_admin() THEN payment_status
            ELSE NULL::text
        END AS payment_status,
    pay_tier,
    offer_rank,
    passed_by,
    release_requested,
    assigned_by,
    offered_at,
    needs_trailer,
    offer_warned,
    open_to_all,
    review_email_sent_at,
    photo_email_sent_at,
    driver_paid_at,
    reviewed_at,
    photos_received_at,
    replied_at,
    review_reminder_sent_at,
    photo_reminder_sent_at,
    mileage_miles,
        CASE
            WHEN rental.is_admin() THEN mileage_fee_usd
            ELSE NULL::numeric
        END AS mileage_fee_usd,
    mileage_needs_review,
    day_of_contact_name,
    day_of_contact_phone,
    day_of_contact_role,
        CASE
            WHEN rental.is_admin() THEN total_usd
            ELSE NULL::numeric
        END AS total_usd,
        CASE
            WHEN rental.is_admin() THEN amount_paid_usd
            ELSE NULL::numeric
        END AS amount_paid_usd,
        CASE
            WHEN rental.is_admin() THEN wix_order_number
            ELSE NULL::text
        END AS wix_order_number,
        CASE
            WHEN rental.is_admin() THEN balance_paid_at
            ELSE NULL::timestamp with time zone
        END AS balance_paid_at,
        CASE
            WHEN rental.is_admin() THEN balance_payment_method
            ELSE NULL::text
        END AS balance_payment_method,
        CASE
            WHEN rental.is_admin() THEN stripe_balance_session_id
            ELSE NULL::text
        END AS stripe_balance_session_id,
        CASE
            WHEN rental.is_admin() THEN balance_due_usd
            ELSE NULL::numeric
        END AS balance_due_usd,
        CASE
            WHEN rental.is_admin() THEN stripe_deposit_session_id
            ELSE NULL::text
        END AS stripe_deposit_session_id,
    owner_notified_at,
        CASE
            WHEN rental.is_admin() THEN stripe_customer_id
            ELSE NULL::text
        END AS stripe_customer_id,
        CASE
            WHEN rental.is_admin() THEN stripe_payment_method_id
            ELSE NULL::text
        END AS stripe_payment_method_id,
        CASE
            WHEN rental.is_admin() THEN balance_reminder_sent_at
            ELSE NULL::timestamp with time zone
        END AS balance_reminder_sent_at,
    wedding_partner_1_name,
    wedding_partner_1_social,
    wedding_partner_2_name,
    wedding_partner_2_social,
    wedding_photographer_name,
    wedding_photographer_email,
    wedding_photographer_instagram,
    day_before_email_sent_at,
    drive_minutes,
        CASE
            WHEN rental.is_admin() THEN hotel_fee_usd
            ELSE NULL::numeric
        END AS hotel_fee_usd,
    hotel_nights,
    hotel_return_at,
    driver_paid_override_reason,
    dropoff_mileage_miles,
        CASE
            WHEN rental.is_admin() THEN dropoff_mileage_fee
            ELSE NULL::numeric
        END AS dropoff_mileage_fee,
    dropoff_drive_minutes,
    dropoff_mileage_needs_review
   FROM rental.bookings b

  WHERE rental.is_classics_user();

revoke all on rental.bookings_for_session from public, anon, authenticated;
grant select on rental.bookings_for_session to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Check-ins, issues, photos: Classics logins read. Insert rules unchanged.
-- ---------------------------------------------------------------------------

drop policy if exists car_checkins_select on rental.car_checkins;
create policy car_checkins_select on rental.car_checkins
  for select to authenticated using (rental.is_classics_user());
revoke update, delete on rental.car_checkins from authenticated;
grant select, insert on rental.car_checkins to authenticated;

drop policy if exists car_issues_select on rental.car_issues;
create policy car_issues_select on rental.car_issues
  for select to authenticated using (rental.is_classics_user());
revoke delete on rental.car_issues from authenticated;
grant select, insert, update on rental.car_issues to authenticated;

drop policy if exists car_checkin_photos_select on rental.car_checkin_photos;
create policy car_checkin_photos_select on rental.car_checkin_photos
  for select to authenticated using (rental.is_classics_user());
revoke update, delete on rental.car_checkin_photos from authenticated;
grant select, insert on rental.car_checkin_photos to authenticated;

-- ---------------------------------------------------------------------------
-- Owner-only and server-only tables
-- ---------------------------------------------------------------------------

-- quote_requests: already admin-only by policy. Scope the write policy to
-- signed-in logins and keep the grants the owner screen uses.
drop policy if exists write_quote_requests on rental.quote_requests;
create policy write_quote_requests on rental.quote_requests
  for all to authenticated using (rental.is_admin()) with check (rental.is_admin());
grant select, insert, update, delete on rental.quote_requests to authenticated;

-- driver_weekly_digest_sends: written only by the Vercel cron with the
-- service role. RLS has no policy, so these grants did nothing useful.
revoke all on rental.driver_weekly_digest_sends from authenticated;

-- ---------------------------------------------------------------------------
-- Storage: car-checkins photos readable by Classics logins only.
-- The insert policy (assigned driver or admin) is unchanged.
-- ---------------------------------------------------------------------------

drop policy if exists car_checkin_storage_read on storage.objects;
create policy car_checkin_storage_read on storage.objects
  for select to authenticated
  using (bucket_id = 'car-checkins' and rental.is_classics_user());
