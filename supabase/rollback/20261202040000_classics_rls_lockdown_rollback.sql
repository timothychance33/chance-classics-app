-- Rollback for supabase/migrations/20261202040000_classics_rls_lockdown.sql.
--
-- NOT APPLIED. Run by hand in ldhmwuhhejaabsvcyzdo only if the lockdown
-- breaks the garage and Tim agrees to reopen access. This puts back the
-- exact policies, grants and view that were live on 2026-12-01, including
-- the holes the lockdown closed (any signed-in account could read all
-- bookings, write through bookings_for_session, and make itself admin).
-- Prefer fixing forward.

-- Storage
drop policy if exists car_checkin_storage_read on storage.objects;
create policy car_checkin_storage_read on storage.objects
  for select to authenticated using (bucket_id = 'car-checkins'::text);

-- View: same columns, no row filter, old grants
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
   FROM rental.bookings b;
grant all on rental.bookings_for_session to authenticated;
grant select on rental.bookings_for_session to service_role;

-- Bookings
drop trigger if exists bookings_00_guard_crew_update on rental.bookings;
drop function if exists rental.guard_crew_booking_update();
drop policy if exists read_bookings on rental.bookings;
drop policy if exists write_bookings on rental.bookings;
drop policy if exists crew_offer_bookings on rental.bookings;
create policy read_bookings on rental.bookings for select using (auth.uid() is not null);
create policy write_bookings on rental.bookings for all using (rental.is_admin()) with check (rental.is_admin());
create policy driver_claim_bookings on rental.bookings for update
  using (auth.uid() is not null) with check (auth.uid() is not null);
-- Column SELECT grants on rental.bookings were not changed by the lockdown.
grant insert, update, delete, truncate, references, trigger on rental.bookings to anon, authenticated;

-- Prep tasks
drop policy if exists read_booking_prep_tasks on rental.booking_prep_tasks;
drop policy if exists write_booking_prep_tasks on rental.booking_prep_tasks;
drop policy if exists crew_update_prep on rental.booking_prep_tasks;
create policy read_booking_prep_tasks on rental.booking_prep_tasks for select using (auth.uid() is not null);
create policy write_booking_prep_tasks on rental.booking_prep_tasks for all using (rental.is_admin()) with check (rental.is_admin());
create policy crew_update_prep on rental.booking_prep_tasks for update
  using (auth.uid() is not null) with check (auth.uid() is not null);
grant all on rental.booking_prep_tasks to anon, authenticated;

-- Cars, staff, templates
drop policy if exists read_cars on rental.cars;
drop policy if exists write_cars on rental.cars;
create policy read_cars on rental.cars for select using (auth.uid() is not null);
create policy write_cars on rental.cars for all using (rental.is_admin()) with check (rental.is_admin());
grant all on rental.cars to anon, authenticated;

drop policy if exists read_staff on rental.staff;
drop policy if exists write_staff on rental.staff;
create policy read_staff on rental.staff for select using (auth.uid() is not null);
create policy write_staff on rental.staff for all using (rental.is_admin()) with check (rental.is_admin());
grant all on rental.staff to anon, authenticated;

drop policy if exists read_car_prep_templates on rental.car_prep_templates;
drop policy if exists write_car_prep_templates on rental.car_prep_templates;
create policy read_car_prep_templates on rental.car_prep_templates for select using (auth.uid() is not null);
create policy write_car_prep_templates on rental.car_prep_templates for all using (rental.is_admin()) with check (rental.is_admin());
grant all on rental.car_prep_templates to anon, authenticated;

-- Profiles
drop policy if exists profiles_read on rental.profiles;
drop policy if exists profiles_self_update on rental.profiles;
drop policy if exists profiles_self_or_admin_write on rental.profiles;
create policy profiles_read on rental.profiles for select using (auth.uid() is not null);
create policy profiles_self_or_admin_write on rental.profiles for update
  using ((auth.uid() = id) or rental.is_admin());
grant all on rental.profiles to anon, authenticated;

-- Check-ins
drop policy if exists car_checkins_select on rental.car_checkins;
create policy car_checkins_select on rental.car_checkins for select to authenticated using (true);
grant all on rental.car_checkins to authenticated;
drop policy if exists car_issues_select on rental.car_issues;
create policy car_issues_select on rental.car_issues for select to authenticated using (true);
grant all on rental.car_issues to authenticated;
drop policy if exists car_checkin_photos_select on rental.car_checkin_photos;
create policy car_checkin_photos_select on rental.car_checkin_photos for select to authenticated using (true);
grant all on rental.car_checkin_photos to authenticated;

-- Quotes and digest log
drop policy if exists write_quote_requests on rental.quote_requests;
create policy write_quote_requests on rental.quote_requests for all using (rental.is_admin()) with check (rental.is_admin());
grant all on rental.quote_requests to anon, authenticated;
grant all on rental.driver_weekly_digest_sends to anon, authenticated;

-- anon schema access and defaults
grant usage on schema rental to anon;
grant usage, select, update on all sequences in schema rental to anon;
alter default privileges for role postgres in schema rental grant all on tables to anon;
alter default privileges for role postgres in schema rental grant all on sequences to anon;
alter default privileges for role postgres in schema rental grant execute on functions to anon;

-- Helpers last (the policies above no longer use them)
drop function if exists rental.is_classics_user();
drop function if exists rental.my_staff_id();
drop function if exists rental.is_crew();
