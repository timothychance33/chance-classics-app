import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { driverPayUsd, offerPayToSend } from '../supabase/functions/send-notification/pay.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const html = read('index.html');
const step1 = read('supabase/migrations/20261202050000_driver_pay_server_side.sql');
const step2 = read('supabase/migrations/20261202050100_hide_pay_rates_from_crew.sql');
const rb1 = read('supabase/rollback/20261202050000_driver_pay_server_side_rollback.sql');
const rb2 = read('supabase/rollback/20261202050100_hide_pay_rates_from_crew_rollback.sql');
const dry = read('supabase/dry-run/20261202050000_driver_pay_checks.sql');
const notify = read('supabase/functions/send-notification/index.ts');

// ---- Migrations: not applied, explicit grants, authenticated only ----
for (const sql of [step1, step2, rb1, rb2]) assert.doesNotMatch(sql, /\bto anon\b|\bto public\b/i);
assert.match(step1, /NOT APPLIED/);
assert.match(step2, /NOT APPLIED/);
assert.match(step1, /20261202040000_classics_rls_lockdown/);
for (const view of ['my_booking_pay', 'staff_for_session', 'cars_for_session']) {
  assert.match(step1, new RegExp(`create or replace view rental\\.${view}\\s+with \\(security_barrier = true, security_invoker = false\\)`));
  assert.match(step1, new RegExp(`revoke all on rental\\.${view} from public, anon, authenticated, service_role;`));
  assert.match(step1, new RegExp(`grant select on rental\\.${view} to authenticated;`));
}
assert.doesNotMatch(step1, /grant [^;]* to [^;]*(anon|public|service_role)/i);

// my_booking_pay: own pay only, tier x the caller's own rate
const payView = step1.slice(step1.indexOf('create or replace view rental.my_booking_pay'), step1.indexOf('create or replace view rental.staff_for_session'));
assert.match(payView, /b\.pay_tier \* s\.pay_rate/);
assert.match(payView, /s\.id = rental\.my_staff_id\(\)/);
assert.match(payView, /rental\.is_crew\(\)/);
assert.match(payView, /b\.driver_id = s\.id/);
assert.match(payView, /b\.driver_id is null/);
assert.match(payView, /status is distinct from 'cancelled'/);
assert.match(payView, /passed_by/);
assert.match(payView, /needs_trailer/);
assert.doesNotMatch(payView, /driver_id = (?!s\.id)/, 'never joins another driver\'s rate');

// staff and cars views: the rate is the owner's only
assert.match(step1, /case when rental\.is_admin\(\) then s\.pay_rate else null::numeric end as pay_rate/);
assert.match(step1, /case when rental\.is_admin\(\) then c\.base_rate else null::numeric end as base_rate/);
assert.equal([...step1.matchAll(/where rental\.is_classics_user\(\);/g)].length, 2, 'both views filter rows to Classics logins');

// Step 2 hides exactly pay_rate and base_rate from authenticated and anon
assert.match(step2, /\('staff', 'pay_rate'\)/);
assert.match(step2, /\('cars',\s+'base_rate'\)/);
assert.match(step2, /revoke select on table rental\.%I from authenticated, anon/);
assert.match(step2, /revoke select \(%I\) on table rental\.%I from authenticated, anon/);
assert.match(step2, /grant select \(%s\) on table rental\.%I to authenticated/);
assert.match(step2, /staff_for_session[\s\S]*cars_for_session[\s\S]*my_booking_pay/);
assert.doesNotMatch(step2, /revoke (insert|update|delete)/i, 'writes are untouched');
assert.doesNotMatch(step2, /grant select[^;]*pay_rate/i);

// Rollbacks: data-free, the order guard is there, nothing opens to anon
assert.match(rb1, /drop view if exists rental\.my_booking_pay;/);
assert.match(rb1, /Run supabase\/rollback\/20261202050100/);
assert.match(rb2, /grant select on table rental\.%I to authenticated/);

// Dry run: always rolls back, per role, never prints a number that is a rate
assert.match(dry, /raise exception 'DRYRUN-ROLLBACK %'/);
for (const login of ['chanceclassics@gmail.com', 'tim@2ndchancemotors.com', '549brr@gmail.com', 'sunbreakerink@gmail.com', 'mainevent2004@yahoo.com']) {
  assert.ok(dry.includes(login), `dry run covers ${login}`);
}
assert.match(dry, /'anon'/);
assert.match(dry, /offer_after_driver_passed/);
assert.match(dry, /job_assigned_to_another_driver/);

// ---- The garage ----
// Crew browsers read staff and cars through the session views and get pay from my_booking_pay.
assert.match(html, /loadSessionRows\('cars_for_session','cars','name'\)/);
assert.match(html, /loadSessionRows\('staff_for_session','staff','name'\)/);
assert.match(html, /from\('my_booking_pay'\)\.select\('booking_id,pay_usd'\)/);
assert.doesNotMatch(html, /SB\.from\('staff'\)\.select/);
assert.doesNotMatch(html, /SB\.from\('cars'\)\.select/);
// The only table reads left are the owner-view fallback inside loadSessionRows.
assert.equal([...html.matchAll(/SB\.from\(table\)\.select\('\*'\)/g)].length, 1);

// Pull the pay helpers out of the page and run them.
function fn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} found`);
  let depth = 0, i = html.indexOf('{', start);
  const from = i;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    if (html[i] === '}' && --depth === 0) break;
  }
  return html.slice(start, i + 1);
}
const ctx = { Number, Math, Array, Map, console };
const rowsOut = [];
vm.createContext(ctx);
vm.runInContext(fn('myPay') + '\n' + fn('missingRelation'), ctx);
assert.equal(ctx.myPay({ pay_tier: 3, pay_usd: 150 }), 150);
assert.equal(ctx.myPay({ pay_tier: 3, pay_usd: '150.5' }), 150.5);
assert.equal(ctx.myPay({ pay_tier: 3, pay_usd: null }), null, 'no server pay, no pay line');
assert.equal(ctx.myPay({ pay_tier: 3 }), null, 'the browser does not work pay out from a tier');
assert.equal(ctx.myPay({ pay_tier: 3, pay_usd: 'x' }), null);
assert.equal(ctx.myPay(null), null);
assert.equal(ctx.missingRelation({ code: 'PGRST205', message: "Could not find the table 'rental.staff_for_session' in the schema cache" }), true);
assert.equal(ctx.missingRelation({ code: '42501', message: 'permission denied for table staff' }), false);

// attachMyPay: owner skips, crew gets only what the server returned.
async function runAttach({ owner, res }) {
  const sandbox = {
    Map, Number, console: { warn() {} }, Promise, Array,
    isOwnerView: () => owner,
    SB: { from: (t) => { assert.equal(t, 'my_booking_pay'); return { select: async () => res }; } },
  };
  vm.createContext(sandbox);
  vm.runInContext('async ' + fn('attachMyPay'), sandbox);
  return JSON.parse(JSON.stringify(await sandbox.attachMyPay([{ id: 'a', pay_tier: 2 }, { id: 'b', pay_tier: 3 }])));
}
assert.deepEqual(await runAttach({ owner: true, res: { data: [] } }), [{ id: 'a', pay_tier: 2 }, { id: 'b', pay_tier: 3 }], 'owner rows are left alone');
assert.deepEqual(await runAttach({ owner: false, res: { data: [{ booking_id: 'b', pay_usd: '120.00' }] } }),
  [{ id: 'a', pay_tier: 2, pay_usd: null }, { id: 'b', pay_tier: 3, pay_usd: 120 }]);
assert.deepEqual(await runAttach({ owner: false, res: { error: { message: 'nope' } } }),
  [{ id: 'a', pay_tier: 2, pay_usd: null }, { id: 'b', pay_tier: 3, pay_usd: null }], 'a failed pay lookup shows no pay, not a wrong one');

// No crew path multiplies a tier by a rate any more.
const myPaySrc = fn('myPay');
assert.doesNotMatch(myPaySrc, /pay_rate/);

// ---- send-notification ----
assert.equal(driverPayUsd(3, 50), 150);
assert.equal(driverPayUsd('2', '47.5'), 95);
assert.equal(driverPayUsd(0, 50), null);
assert.equal(driverPayUsd(6, 50), null);
assert.equal(driverPayUsd(3, 0), null);
assert.equal(driverPayUsd(3, null), null);
assert.equal(driverPayUsd(null, 50), null);
assert.equal(offerPayToSend({ via: 'driver', serverPay: 150, bodyPay: 9999 }), 150, 'server figure wins');
assert.equal(offerPayToSend({ via: 'driver', serverPay: null, bodyPay: 9999 }), null, 'a driver session cannot choose the pay line');
assert.equal(offerPayToSend({ via: 'admin', serverPay: null, bodyPay: 80 }), 80);
assert.equal(offerPayToSend({ via: 'secret', serverPay: null, bodyPay: undefined }), null);
assert.match(notify, /import \{ driverPayUsd, offerPayToSend \} from "\.\/pay\.mjs";/);
assert.match(notify, /const via = await authorize\(req, body\);/);
assert.match(notify, /type === "offer"\s*\?\s*offerPayToSend\(/);
assert.match(notify, /select\("pay_tier"\)/);
assert.match(notify, /select\("email,role,active,pay_rate"\)/);
assert.doesNotMatch(notify, /return true;\n\}\n\n\/\/ Offer and re-offer/, 'authorize says who is calling, not only yes or no');
assert.doesNotMatch(notify, /service_role/);

console.log('driver-pay-server tests passed');
