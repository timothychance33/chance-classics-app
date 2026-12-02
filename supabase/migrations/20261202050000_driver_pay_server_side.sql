-- Driver pay is worked out on the server. Step 1 of 2: ADD only.
--
-- NOT APPLIED. Do not run this from a deploy. Apply it by hand in project
-- ldhmwuhhejaabsvcyzdo (shared with the Speed Shop and the Motors DMS) only
-- after Tim approves. Undo: supabase/rollback/20261202050000_driver_pay_server_side_rollback.sql.
-- Check: supabase/dry-run/20261202050000_driver_pay_checks.sql (always rolls back).
--
-- Needs 20261202040000_classics_rls_lockdown.sql first (rental.is_crew,
-- rental.my_staff_id, rental.is_classics_user).
--
-- The problem: a driver's browser loaded every driver's rental.staff.pay_rate
-- and every car's rental.cars.base_rate (the listed price), because the garage
-- worked out an offer's pay in the browser (tier x rate). Tim's rule: customer
-- payment and listed-price amounts are owner-only, and a driver should see
-- only their own pay.
--
-- This file adds three read-only views and changes nothing that exists, so the
-- garage that is live today keeps working:
--
--   rental.my_booking_pay     one row per booking the signed-in CREW member
--                             earns on or has been offered: (booking_id,
--                             pay_usd = pay_tier x THEIR rate). Their own jobs,
--                             plus open offers meant for them. Never another
--                             driver's pay. No rows for the owner, anyone who
--                             is not active crew, or anon.
--   rental.staff_for_session  rental.staff for Classics logins; pay_rate is
--                             filled in only for the owner (rental.is_admin()).
--   rental.cars_for_session   rental.cars for Classics logins; base_rate is
--                             filled in only for the owner.
--
-- Step 2 (20261202050100_hide_pay_rates_from_crew.sql) then stops the
-- authenticated role reading those two columns from the tables. Apply step 1,
-- deploy the garage that reads these views, then apply step 2.
--
-- The views run as their owner (security_invoker = false), the same pattern
-- as rental.bookings_for_session, so they can read pay_rate and base_rate
-- after step 2 revokes them from logins. Because a view skips the table's RLS,
-- each one filters rows itself. Functions used inside a view are
-- permission-checked as the signed-in role, which is why is_crew,
-- my_staff_id, is_classics_user and is_admin must stay executable by
-- authenticated (the lockdown file grants them).
--
-- Grants: authenticated only. anon, PUBLIC get nothing. service_role is not
-- granted: the edge functions and the public site read the tables directly.
--
-- When a column is added to rental.staff or rental.cars later, add it to the
-- matching view (and, after step 2, give authenticated column SELECT on it).

do $$
begin
  if to_regprocedure('rental.is_crew()') is null
     or to_regprocedure('rental.my_staff_id()') is null
     or to_regprocedure('rental.is_classics_user()') is null then
    raise exception
      'rental.is_crew / my_staff_id / is_classics_user are missing. Apply 20261202040000_classics_rls_lockdown.sql first.';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- My pay: tier x my rate, for my own jobs and the offers meant for me.
--   * own: driver_id is me.
--   * offer: no driver yet, the job is in the waterfall (offer_rank set) or
--     open to all, I am an active driver in the rotation (priority set), I
--     have not passed on it, and I can pull the trailer if it needs one.
-- Cancelled jobs, jobs with no tier and a missing or zero rate give no row.
-- ---------------------------------------------------------------------------

create or replace view rental.my_booking_pay
with (security_barrier = true, security_invoker = false)
as
select
  b.id as booking_id,
  (b.pay_tier * s.pay_rate)::numeric as pay_usd
from rental.staff s
join rental.bookings b
  on b.pay_tier is not null
 and b.pay_tier > 0
 and b.status is distinct from 'cancelled'
where rental.is_crew()
  and s.id = rental.my_staff_id()
  and s.pay_rate is not null
  and s.pay_rate > 0
  and (
    b.driver_id = s.id
    or (
      b.driver_id is null
      and (b.open_to_all is true or b.offer_rank is not null)
      and s.priority is not null
      and 'driver' = any (string_to_array(regexp_replace(lower(coalesce(s.role, '')), '\s', '', 'g'), ','))
      and not (s.id = any (coalesce(b.passed_by, '{}'::uuid[])))
      and (b.needs_trailer is not true or s.pulls_trailer is not false)
    )
  );

-- ---------------------------------------------------------------------------
-- staff and cars as the garage reads them
-- ---------------------------------------------------------------------------

create or replace view rental.staff_for_session
with (security_barrier = true, security_invoker = false)
as
select
  s.id,
  s.name,
  s.role,
  s.phone,
  s.email,
  s.active,
  s.created_at,
  case when rental.is_admin() then s.pay_rate else null::numeric end as pay_rate,
  s.priority,
  s.pulls_trailer
from rental.staff s
where rental.is_classics_user();

create or replace view rental.cars_for_session
with (security_barrier = true, security_invoker = false)
as
select
  c.id,
  c.name,
  c.year,
  c.make,
  c.model,
  c.color,
  c.photo_url,
  c.status,
  c.notes,
  c.created_at,
  case when rental.is_admin() then c.base_rate else null::numeric end as base_rate,
  c.book_url
from rental.cars c
where rental.is_classics_user();

-- Read-only for everyone. Writes still go to the tables, where RLS lets only
-- the owner write.
revoke all on rental.my_booking_pay from public, anon, authenticated, service_role;
revoke all on rental.staff_for_session from public, anon, authenticated, service_role;
revoke all on rental.cars_for_session from public, anon, authenticated, service_role;
grant select on rental.my_booking_pay to authenticated;
grant select on rental.staff_for_session to authenticated;
grant select on rental.cars_for_session to authenticated;

comment on view rental.my_booking_pay is
  'Pay (booking pay_tier x the signed-in crew member''s own pay_rate) for that member''s own jobs and the open offers meant for them. No other driver''s pay. No rows for the owner or a non-crew login.';
comment on view rental.staff_for_session is
  'Garage read model of rental.staff. pay_rate is filled in for the owner only; Classics logins get null. No rows for non-Classics logins.';
comment on view rental.cars_for_session is
  'Garage read model of rental.cars. base_rate (the listed price) is filled in for the owner only; Classics logins get null. No rows for non-Classics logins.';

notify pgrst, 'reload schema';
