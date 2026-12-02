import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const sql = read('supabase/migrations/20261202040000_classics_rls_lockdown.sql');
const rollback = read('supabase/rollback/20261202040000_classics_rls_lockdown_rollback.sql');
const checks = read('supabase/dry-run/20261202040000_classics_rls_lockdown_checks.sql');
const html = read('index.html');
const code = sql.replace(/^\s*--.*$/gm, '');

// Hand-applied only.
assert.match(sql, /NOT APPLIED/);
assert.match(rollback, /NOT APPLIED/);

// Crew is an active staff row matched by the signed-in email, not a profile role.
const crew = code.slice(code.indexOf('create or replace function rental.is_crew()'), code.indexOf('create or replace function rental.my_staff_id()'));
assert.match(crew, /security definer/);
assert.match(crew, /set search_path = ''/);
assert.match(crew, /s\.active is true/);
assert.match(crew, /lower\(s\.email\) = lower\(auth\.jwt\(\) ->> 'email'\)/);
assert.doesNotMatch(crew, /profiles/);
for (const fn of ['is_crew', 'my_staff_id', 'is_classics_user']) {
  assert.match(code, new RegExp(`revoke all on function rental\\.${fn}\\(\\) from public, anon;`));
  assert.match(code, new RegExp(`grant execute on function rental\\.${fn}\\(\\) to authenticated, service_role;`));
}

// No "any signed-in user" rules are left, and every policy is scoped to authenticated.
assert.doesNotMatch(code, /auth\.uid\(\) is not null\)\s*(with check|;)/i);
assert.doesNotMatch(code, /using \(true\)/i);
for (const m of code.matchAll(/create policy (\w+) on ([\w.]+)\s+for (\w+)\s+to (\w+)/g)) {
  assert.equal(m[4], 'authenticated', `${m[1]} on ${m[2]} is for authenticated only`);
}
const policyCount = [...code.matchAll(/create policy /g)].length;
const scopedCount = [...code.matchAll(/create policy \w+ on [\w.]+\s+for \w+\s+to authenticated/g)].length;
assert.equal(policyCount, scopedCount, 'every new policy names its role');

// Reads for Classics logins only.
for (const [table, policy] of [
  ['rental.staff', 'read_staff'],
  ['rental.cars', 'read_cars'],
  ['rental.car_prep_templates', 'read_car_prep_templates'],
  ['rental.booking_prep_tasks', 'read_booking_prep_tasks'],
  ['rental.bookings', 'read_bookings'],
  ['rental.car_checkins', 'car_checkins_select'],
  ['rental.car_issues', 'car_issues_select'],
  ['rental.car_checkin_photos', 'car_checkin_photos_select'],
]) {
  assert.match(code, new RegExp(`create policy ${policy} on ${table.replace('.', '\\.')}\\s+for select to authenticated using \\(rental\\.is_classics_user\\(\\)\\)`));
}

// Profiles: own row, and the only self-edit is must_change_pw (no self-promotion to admin).
assert.match(code, /using \(id = auth\.uid\(\) or rental\.is_admin\(\)\)/);
assert.match(code, /revoke insert, update, delete on rental\.profiles from authenticated;/);
assert.match(code, /grant update \(must_change_pw\) on rental\.profiles to authenticated;/);
assert.doesNotMatch(code, /grant update[^;]*\brole\b[^;]*on rental\.profiles/);
assert.doesNotMatch(code, /profiles_self_or_admin_write on rental\.profiles\s+for/);

// Bookings: crew may only touch the offer and release columns.
const guard = code.slice(code.indexOf('create or replace function rental.guard_crew_booking_update()'), code.indexOf('revoke all on function rental.guard_crew_booking_update()'));
for (const col of ['passed_by', 'offer_rank', 'offered_at', 'offer_warned', 'release_requested']) {
  assert.match(guard, new RegExp(`'${col}'`));
}
for (const col of ['driver_id', 'status', 'car_id', 'total_usd', 'notes', 'customer_name']) {
  assert.doesNotMatch(guard.slice(guard.indexOf('crew_cols'), guard.indexOf('skip_cols')), new RegExp(`'${col}'`));
}
assert.match(guard, /current_user is distinct from 'authenticated'/);
assert.match(guard, /'balance_due_usd'/);
assert.match(code, /create trigger bookings_00_guard_crew_update\s+before update on rental\.bookings/);
assert.ok('bookings_00_guard_crew_update' < 'bookings_confirm_paid', 'guard fires before the paid trigger');
assert.match(code, /driver_id is null or driver_id = rental\.my_staff_id\(\)/);
assert.doesNotMatch(code, /create policy driver_claim_bookings/);

// The view keeps its columns, gains a row filter, and becomes read-only.
const view = code.slice(code.indexOf('create or replace view rental.bookings_for_session'), code.indexOf('revoke all on rental.bookings_for_session'));
assert.match(view, /security_barrier = true, security_invoker = false/);
assert.match(view, /FROM rental\.bookings b\s+WHERE rental\.is_classics_user\(\);/);
for (const col of ['total_usd', 'amount_paid_usd', 'payment_status', 'stripe_customer_id', 'wix_order_number', 'hotel_fee_usd', 'mileage_fee_usd', 'dropoff_mileage_fee']) {
  assert.match(view, new RegExp(`WHEN rental\\.is_admin\\(\\) THEN ${col}`), `${col} stays owner-only in the view`);
}
assert.match(code, /revoke all on rental\.bookings_for_session from public, anon, authenticated;/);
assert.match(code, /grant select on rental\.bookings_for_session to authenticated, service_role;/);

// The money column lock from 20261117203000 is not loosened.
assert.doesNotMatch(code, /grant select on (table )?rental\.bookings to/);
assert.doesNotMatch(code, /grant select \([^)]*(total_usd|amount_paid_usd|notes|payment_status)[^)]*\) on (table )?rental\.bookings/);

// Prep: crew may tick and assign only.
assert.match(code, /grant update \(done, done_at, assigned_to\) on rental\.booking_prep_tasks to authenticated;/);

// anon gets nothing; service_role is never revoked.
assert.match(code, /revoke all on all tables in schema rental from anon;/);
assert.match(code, /revoke usage on schema rental from anon;/);
assert.match(code, /alter default privileges for role postgres in schema rental revoke all on tables from anon;/);
assert.doesNotMatch(code, /grant [^;]* to [^;]*\banon\b/);
assert.doesNotMatch(code, /revoke [^;]* from [^;]*service_role/);

// Logins and the signup trigger are not touched.
assert.doesNotMatch(code, /handle_new_user/);
assert.doesNotMatch(code, /auth\.users/);
assert.doesNotMatch(code, /create or replace function rental\.is_admin/);

// Storage: car-checkins reads need a Classics login.
assert.match(code, /create policy car_checkin_storage_read on storage\.objects\s+for select to authenticated\s+using \(bucket_id = 'car-checkins' and rental\.is_classics_user\(\)\)/);
assert.doesNotMatch(code, /car_checkin_storage_insert/);

// Rollback puts back every policy it drops.
for (const name of ['read_bookings', 'write_bookings', 'driver_claim_bookings', 'crew_update_prep', 'profiles_self_or_admin_write', 'car_checkin_storage_read', 'read_staff', 'read_cars']) {
  assert.match(rollback, new RegExp(`create policy ${name} `));
}
assert.match(rollback, /drop trigger if exists bookings_00_guard_crew_update/);
assert.match(rollback, /grant usage on schema rental to anon;/);

// Dry-run checks always roll back.
assert.match(checks, /raise exception 'DRYRUN-ROLLBACK %'/);
assert.match(checks, /errcode = 'UNDO1'/);
assert.doesNotMatch(checks, /\bcommit\b/i);

// Garage: non-crew logins get a clear screen instead of an empty app.
const load = html.slice(html.indexOf('async function loadAll'), html.indexOf('function matchingBookingForQuote'));
assert.match(load, /if\(!isAdmin\(\) && !myStaffId\(\)\)\{ showNoClassicsAccess\(\); return; \}/);
assert.ok(load.indexOf('showNoClassicsAccess') < load.indexOf('autoMatchQuotes'));
assert.ok(load.indexOf('showNoClassicsAccess') > load.indexOf('DATA={'));
assert.match(html, /function showNoClassicsAccess\(\)\{/);
assert.match(html, /isn't on the Chance Classics crew list/);

console.log('classics-rls-lockdown ok');
