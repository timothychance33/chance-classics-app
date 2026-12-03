import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { allowNotify, OWNER_ONLY_NOTIFY_TYPES, DRIVER_NOTIFY_TYPES } from '../supabase/functions/send-notification/access.mjs';
import * as email from '../supabase/functions/_shared/booking-receipt-email.mjs';
import * as site from '../site/lib/booking-receipt.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const html = read('index.html');
const fn = read('supabase/functions/send-notification/index.ts');
const shared = read('supabase/functions/send-notification/shared.ts');
const route = read('site/app/api/bookings/resend-receipt/route.ts');
const notifyLib = read('site/lib/owner-booking-notify.ts');
const mig = read('supabase/migrations/20261203150000_bookings_receipt_resent_at.sql');
const rb = read('supabase/rollback/20261203150000_bookings_receipt_resent_at_rollback.sql');

// ---- Who may send it: owner or a server job. Never a driver or other crew login.
assert.deepEqual(OWNER_ONLY_NOTIFY_TYPES, ['booking_receipt']);
assert.equal(DRIVER_NOTIFY_TYPES.includes('booking_receipt'), false);
assert.deepEqual(allowNotify({ secretOk: false, roles: ['admin'], type: 'booking_receipt' }), { ok: true, via: 'admin' });
assert.deepEqual(allowNotify({ secretOk: true, roles: [], type: 'booking_receipt' }), { ok: true, via: 'secret' });
assert.deepEqual(allowNotify({ secretOk: false, roles: ['driver'], type: 'booking_receipt' }), { ok: false, via: 'denied' });
assert.deepEqual(allowNotify({ secretOk: false, roles: 'driver,mechanic', type: 'booking_receipt' }), { ok: false, via: 'denied' });
assert.deepEqual(allowNotify({ secretOk: false, roles: ['staff'], type: 'booking_receipt' }), { ok: false, via: 'denied' });
assert.deepEqual(allowNotify({ secretOk: false, roles: [], type: 'booking_receipt' }), { ok: false, via: 'denied' });
assert.equal(allowNotify({ secretOk: false, roles: ['admin', 'driver'], type: 'booking_receipt' }).via, 'admin');
// A driver still gets the emails the garage already lets them send.
assert.equal(allowNotify({ secretOk: false, roles: ['driver'], type: 'claimed' }).via, 'driver');

// ---- Recipients: one address, an optional CC, and no header tricks.
assert.deepEqual(email.parseRecipient(' maranda@august-events.com '), { ok: true, email: 'maranda@august-events.com' });
assert.equal(email.parseRecipient('').ok, false);
assert.equal(email.parseRecipient('not an email').ok, false);
assert.equal(email.parseRecipient('a@b.com, c@d.com').ok, false, 'one main recipient only');
assert.equal(email.parseRecipient('a@b.com\nBcc: x@y.com').ok, false);
assert.deepEqual(email.parseCcList('', 'a@b.com'), { ok: true, emails: [] });
assert.deepEqual(email.parseCcList('p@x.com; q@x.com  P@X.COM, A@B.com', 'a@b.com'), { ok: true, emails: ['p@x.com', 'q@x.com'] });
assert.equal(email.parseCcList('p@x.com, nope', 'a@b.com').ok, false);
assert.equal(email.parseCcList('1@x.com,2@x.com,3@x.com,4@x.com', 'a@b.com').ok, false);
for (const input of ['', 'x', 'a@b.com', ' A@B.com ', 'a@b.com,c@d', 'a@b.com\r\nBcc: z@z.com', 'a b@c.com']) {
  assert.deepEqual(site.parseRecipient(input), email.parseRecipient(input), `site and function agree on ${JSON.stringify(input)}`);
}
for (const input of ['', 'p@x.com', 'p@x.com, q@x.com;a@b.com', 'p@x.com nope', '1@x.com,2@x.com,3@x.com,4@x.com']) {
  assert.deepEqual(site.parseCcList(input, 'a@b.com'), email.parseCcList(input, 'a@b.com'), `site and function agree on cc ${JSON.stringify(input)}`);
}

// ---- The email.
const booking = {
  id: 'ce74d81f-c9cc-4388-b4f4-1c3ecbb4315f',
  event_type: 'wedding',
  event_date: '2027-02-27',
  start_time: '14:00',
  end_time: '16:00',
  car_name: 'Phyllis — 1941 Buick Super',
  pickup_location: '3501 Forsythe Ave, Monroe',
  return_location: '3501 Forsythe Ave, Monroe',
};
const input = {
  booking,
  greeting_name: 'Maranda Cardinale',
  total_usd: 1018.71,
  paid_usd: 250,
  balance_usd: 768.71,
  receipts: [
    { label: 'Deposit', amount_usd: 250, url: 'https://pay.stripe.com/receipts/payment/CAcaFwoVYWNjdF8x_abc' },
    { label: 'Not stripe', amount_usd: 5, url: 'https://evil.example/receipt' },
    { label: 'Insecure', amount_usd: 5, url: 'http://pay.stripe.com/receipts/x' },
  ],
};
assert.equal(email.receiptSubject(booking), 'Your Chance Classics booking confirmation and receipt — Saturday, February 27, 2027');
assert.equal(email.longEventDate('2027-02-27'), 'Saturday, February 27, 2027');
assert.equal(email.longEventDate(''), '');
const body = email.receiptHtml(input);
const text = email.receiptText(input);
for (const out of [body, text]) {
  assert.match(out, /Hi Maranda,/);
  assert.match(out, /Saturday, February 27, 2027/);
  assert.match(out, /2:00 PM – 4:00 PM/);
  assert.match(out, /Phyllis — 1941 Buick Super/);
  assert.match(out, /3501 Forsythe Ave, Monroe/);
  assert.match(out, /\$1018\.71/);
  assert.match(out, /\$250\.00/);
  assert.match(out, /\$768\.71/);
  assert.match(out, /due the day before your event/);
  assert.match(out, /10\.25% sales tax/);
  assert.match(out, /https:\/\/pay\.stripe\.com\/receipts\/payment\/CAcaFwoVYWNjdF8x_abc/);
  assert.doesNotMatch(out, /evil\.example/);
  assert.doesNotMatch(out, /http:\/\/pay\.stripe\.com/);
  assert.match(out, /\(318\) 344-5001/);
}
assert.match(text, /Total: \$1018\.71\nAmount paid: \$250\.00\nBalance due: \$768\.71/);
assert.match(body, /Booking confirmation/);
assert.deepEqual(email.cleanReceipts(input.receipts).map((r) => r.label), ['Deposit']);
assert.equal(email.cleanReceipts([{ url: input.receipts[0].url }, { url: input.receipts[0].url }]).length, 1, 'same link once');
assert.match(email.receiptText({ ...input, greeting_name: '' }), /^Hello,/, 'a planner with no booking name gets a plain hello');
assert.match(email.receiptText({ ...input, balance_usd: 0, paid_usd: 1018.71 }), /paid in full/);
assert.match(email.receiptText({ ...input, tax_exempt: true }), /Tax exempt\./);
assert.doesNotMatch(email.receiptText({ ...input, tax_exempt: true }), /10\.25%/);
const sneaky = email.receiptHtml({ ...input, booking: { ...booking, event_type: '<script>alert(1)</script>' } });
assert.doesNotMatch(sneaky, /<script>/);

// ---- Receipt lookup with a fake Stripe.
const charge = (id, cents, extra = {}) => ({ id, amount: cents, amount_captured: cents, amount_refunded: 0, receipt_url: `https://pay.stripe.com/receipts/${id}`, ...extra });
const intent = (id, ch, extra = {}) => ({ id, status: 'succeeded', latest_charge: ch, ...extra });
function fakeStripe({ sessions = {}, intents = {}, charges = {} }) {
  const calls = [];
  return {
    calls,
    checkout: { sessions: { retrieve: async (id, opts) => { calls.push(['session', id, opts]); if (!sessions[id]) throw new Error(`No such checkout.session: '${id}'`); return sessions[id]; } } },
    paymentIntents: { retrieve: async (id, opts) => { calls.push(['intent', id, opts]); if (!intents[id]) throw new Error(`No such payment_intent: '${id}'`); return intents[id]; } },
    charges: { retrieve: async (id) => { calls.push(['charge', id]); return charges[id]; } },
  };
}
const row = { stripe_deposit_session_id: 'cs_live_dep', stripe_balance_session_id: '' };
let found = await site.collectReceipts(
  fakeStripe({ sessions: { cs_live_dep: { payment_status: 'paid', payment_intent: intent('pi_dep', charge('ch_dep', 25000)) } } }),
  row,
  [],
);
assert.deepEqual(found, { receipts: [{ label: 'Deposit', amount_usd: 250, url: 'https://pay.stripe.com/receipts/ch_dep' }], problems: [] });

const stripe = fakeStripe({
  sessions: {
    cs_live_dep: { payment_status: 'paid', payment_intent: intent('pi_dep', charge('ch_dep', 25000)) },
    cs_live_bal: { payment_status: 'paid', payment_intent: intent('pi_bal', charge('ch_bal', 76871)) },
    cs_live_open: { payment_status: 'unpaid', payment_intent: null },
  },
  intents: { pi_card: intent('pi_card', 'ch_card'), pi_bal: intent('pi_bal', charge('ch_bal', 76871)) },
  charges: { ch_card: charge('ch_card', 5000, { amount_refunded: 2000 }) },
});
found = await site.collectReceipts(
  stripe,
  { stripe_deposit_session_id: 'cs_live_dep', stripe_balance_session_id: 'cs_live_bal' },
  [
    { reason: 'balance', status: 'succeeded', stripe_checkout_session_id: 'cs_live_bal', stripe_payment_intent_id: 'pi_bal' },
    { reason: 'overage', status: 'succeeded', stripe_checkout_session_id: null, stripe_payment_intent_id: 'pi_card' },
    { reason: 'damage', status: 'failed', stripe_checkout_session_id: null, stripe_payment_intent_id: 'pi_failed' },
    { reason: 'balance', status: 'pending', stripe_checkout_session_id: 'cs_live_open', stripe_payment_intent_id: null },
  ],
);
assert.deepEqual(found.receipts.map((r) => [r.label, r.amount_usd]), [['Deposit', 250], ['Balance', 768.71], ['Extra hours or mileage (partly refunded)', 50]]);
assert.deepEqual(found.problems, [], 'failed and pending charge rows are ignored, and a repeated payment is listed once');
assert.equal(stripe.calls.filter(([kind, id]) => kind === 'session' && id === 'cs_live_bal').length, 1, 'the balance session is read once');
assert.deepEqual(stripe.calls[0][2], { expand: ['payment_intent.latest_charge'] });
assert.equal(site.receiptsCoverPaid(found.receipts, 1068.71), true);
assert.equal(site.receiptsCoverPaid(found.receipts, 250), false);

found = await site.collectReceipts(
  fakeStripe({ sessions: { cs_live_open: { payment_status: 'unpaid' } } }),
  { stripe_deposit_session_id: 'cs_live_gone', stripe_balance_session_id: 'cs_live_open' },
  [],
);
assert.equal(found.receipts.length, 0);
assert.deepEqual(found.problems.map((p) => p.label), ['Deposit', 'Balance']);
assert.match(found.problems[0].error, /No such checkout\.session/);
assert.match(found.problems[1].error, /never paid/);
found = await site.collectReceipts(fakeStripe({}), {}, []);
assert.deepEqual(found, { receipts: [], problems: [] });
found = await site.collectReceipts(
  fakeStripe({ sessions: { cs_live_dep: { payment_status: 'paid', payment_intent: intent('pi_x', charge('ch_x', 100, { receipt_url: null })) } } }),
  row,
  [],
);
assert.match(found.problems[0].error, /no receipt link/i);

// ---- The edge function.
assert.match(fn, /type === "booking_receipt"/);
assert.match(fn, /car_name: carLabelFor\(b\.car\) \|\| b\.car_name/, 'car shown as the public label, like the day-before email');
assert.match(fn, /parseRecipient\(body\.to\)/);
assert.match(fn, /parseCcList\(body\.cc, recipient\.email\)/);
assert.match(fn, /cleanReceipts\(body\.receipts\)/);
assert.match(fn, /requires at least one Stripe receipt link/);
assert.match(fn, /sendEmail\(recipient\.email, receiptSubject\(b\), receiptHtml\(mail\), receiptText\(mail\), \{ cc: cc\.emails \}\)/);
assert.match(fn, /via === "driver"[\s\S]{0,200}status: 403/);
assert.match(shared, /options\?: \{ cc\?: string\[\] \}/);
assert.match(shared, /\.\.\.\(cc\.length \? \{ cc \} : \{\}\)/);
assert.match(shared, /from: `Chance Classics <\$\{FROM_EMAIL\}>`/, 'same sender as every other customer email');
assert.match(shared, /reply_to: REPLY_TO/);

// ---- The site route.
assert.match(route, /authorizeCharge\(request\)/);
assert.match(route, /if \(!auth\.ok\)/);
assert.ok(route.indexOf('authorizeCharge(request)') < route.indexOf('rentalDb()'), 'role check runs before any database read');
assert.ok(route.indexOf('authorizeCharge(request)') < route.indexOf('new Stripe('), 'role check runs before Stripe');
assert.match(route, /raw\.preview === true/);
assert.match(route, /status: 422|, 422\)/);
assert.match(route, /receipt_resent_at/);
assert.match(route, /emailCustomerBookingReceipt\(/);
assert.match(route, /cancelled/);
assert.match(route, /select\("name,year,make,model"\)/);
assert.doesNotMatch(route, /service_role/);
assert.match(notifyLib, /type: "booking_receipt"/);
assert.match(notifyLib, /export async function emailCustomerBookingReceipt/);
assert.match(read('site/lib/charge-auth.ts'), /includes\("admin"\)/, 'the route reuses the admin-only charge check');

// ---- The owner app.
assert.match(html, /const RESEND_RECEIPT_API_URL = '\/api\/bookings\/resend-receipt\/'/);
assert.match(html, /function resendReceiptHtml\(b\)\{\s*if\(!isOwnerView\(\)\|\|!b\) return '';/, 'panel is empty for anyone but the owner');
assert.match(html, /\$\{isOwnerView\(\)\?resendReceiptHtml\(b\):''\}/, 'booking details only draws it for the owner');
assert.equal((html.match(/resendReceiptHtml\(/g) || []).length, 2, 'drawn in one place only');
assert.match(html, /Resend confirmation &amp; receipt<\/button>/);
assert.match(html, /id="rrTo-\$\{sid\}"[^>]*value="\$\{esc\(email\)\}"/, 'recipient defaults to the customer email');
assert.match(html, /id="rrCc-\$\{sid\}"/);
assert.doesNotMatch(html, /service_role/);

const start = html.indexOf('const receiptBusy=new Set();');
const end = html.indexOf('function dayBeforeEmailLine(b){');
assert.ok(start > 0 && end > start);
const handlerSource = html.slice(start, end);

async function runHandler({ owner = true, answer = true, responses }) {
  const els = {
    'rrTo-b1': { value: ' maranda@august-events.com ' },
    'rrCc-b1': { value: 'tim@example.com' },
    'rrMsg-b1': { textContent: '' },
    'rrBtn-b1': { disabled: false },
  };
  const fetched = [];
  const asked = [];
  const toasts = [];
  const queue = [...responses];
  const ctx = {
    isOwnerView: () => owner,
    findBooking: (id) => (id === 'b1' ? { id: 'b1' } : null),
    bookingIdKey: (id) => String(id),
    toast: (m) => toasts.push(m),
    confirm: (q) => { asked.push(q); return answer; },
    moneyFmt: (n) => '$' + Number(n).toFixed(2),
    networkErrorDetail: (e) => 'Network error ' + e.message,
    document: { getElementById: (id) => els[id] || null },
    sessionBearerHeaders: async () => ({ Authorization: 'Bearer test' }),
    readChargeBody: async (r) => ({ data: r.data, detail: 'HTTP ' + r.status }),
    fetch: async (url, init) => {
      fetched.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      const next = queue.shift();
      return { status: next.status, ok: next.status < 400, data: next.data };
    },
    RESEND_RECEIPT_API_URL: '/api/bookings/resend-receipt/',
  };
  vm.createContext(ctx);
  vm.runInContext(`${handlerSource}\nthis.resendReceipt = resendReceipt;`, ctx);
  await ctx.resendReceipt('b1');
  return { els, fetched, asked, toasts };
}
const preview = { status: 200, data: { ok: true, preview: true, to: 'maranda@august-events.com', cc: ['tim@example.com'], receipts: [{ label: 'Deposit', amountUsd: 250 }], problems: [], paidUsd: 250, receiptsMatchPaid: true } };

let run = await runHandler({ owner: false, responses: [] });
assert.equal(run.fetched.length, 0, 'a non-owner view never calls the server');
assert.deepEqual(run.toasts, ['Owner only']);

run = await runHandler({ answer: false, responses: [preview] });
assert.equal(run.fetched.length, 1, 'declining the confirmation sends nothing');
assert.equal(run.fetched[0].body.preview, true);
assert.equal(run.fetched[0].url, '/api/bookings/resend-receipt/');
assert.equal(run.fetched[0].auth, 'Bearer test');
assert.equal(run.fetched[0].body.to, 'maranda@august-events.com');
assert.equal(run.fetched[0].body.cc, 'tim@example.com');
assert.match(run.asked[0], /Send the booking confirmation and 1 Stripe receipt \(Deposit \$250\.00\) to maranda@august-events\.com, cc tim@example\.com\?/);
assert.equal(run.els['rrMsg-b1'].textContent, 'Not sent.');
assert.equal(run.els['rrBtn-b1'].disabled, false);

run = await runHandler({ responses: [preview, { status: 200, data: { ok: true, to: 'maranda@august-events.com', cc: ['tim@example.com'] } }] });
assert.equal(run.fetched.length, 2);
assert.equal(run.fetched[1].body.preview, undefined, 'the second call is the real send');
assert.equal(run.els['rrMsg-b1'].textContent, 'Sent to maranda@august-events.com (cc tim@example.com).');
assert.deepEqual(run.toasts, ['Confirmation and receipt sent']);
assert.equal(run.els['rrBtn-b1'].disabled, false);

run = await runHandler({ responses: [preview, { status: 502, data: { error: 'Resend 422: bad address' } }] });
assert.equal(run.els['rrMsg-b1'].textContent, 'Not sent. Resend 422: bad address');
assert.deepEqual(run.toasts, []);

run = await runHandler({ responses: [{ status: 401, data: { error: 'Sign in as the owner to resend a confirmation and receipt.' } }] });
assert.equal(run.fetched.length, 1);
assert.equal(run.asked.length, 0, 'no confirmation is asked when the lookup fails');
assert.match(run.els['rrMsg-b1'].textContent, /^Not sent\. Sign in as the owner/);

run = await runHandler({ responses: [{ ...preview, data: { ...preview.data, receiptsMatchPaid: false, paidUsd: 500, problems: [{ label: 'Balance', error: 'that checkout was never paid' }] } }], answer: false });
assert.match(run.asked[0], /these receipts total \$250\.00 but the booking shows \$500\.00 paid/);
assert.match(run.asked[0], /Not included: Balance \(that checkout was never paid\)/);

// ---- The optional migration. Not applied by the PR.
assert.match(mig, /NOT APPLIED/);
assert.match(mig, /ldhmwuhhejaabsvcyzdo/);
assert.match(mig, /add column if not exists receipt_resent_at timestamptz/);
assert.match(mig, /grant select \(receipt_resent_at\), update \(receipt_resent_at\) on table rental\.bookings to service_role;/);
assert.doesNotMatch(mig, /create table/i);
assert.doesNotMatch(mig, /\bto\s+(public|anon|authenticated)\b/i, 'crew logins get no grant on the new column');
assert.doesNotMatch(mig, /\b(delete from|truncate|drop )/i);
assert.match(rb, /NOT APPLIED/);
assert.match(rb, /drop column if exists receipt_resent_at/);

console.log('resend-receipt tests passed');
