// Resend confirmation & receipt: the pieces the site route needs.
// No secrets. The Stripe client is passed in, so node tests can fake it.
//
// Receipt links are charge.receipt_url from Stripe: one per paid Checkout
// session or payment intent on the booking (deposit, balance, and any later
// card charge in booking_charges). Each payment intent is listed once.

// The three recipient helpers below are a copy of
// supabase/functions/_shared/booking-receipt-email.mjs. The edge function
// checks again before it sends. A test runs both copies on the same input.
const EMAIL = /^[^\s@,;<>()"'\\]+@[^\s@,;<>()"'\\]+\.[^\s@,;<>()"'\\]{2,}$/;
export const MAX_CC = 3;

export function isEmailAddress(value) {
  const text = String(value ?? "").trim();
  return text.length <= 254 && EMAIL.test(text);
}

/** @param {unknown} value @returns {{ ok: true, email: string } | { ok: false, error: string }} */
export function parseRecipient(value) {
  const text = String(value ?? "").trim();
  if (!text) return { ok: false, error: "Enter an email address to send to." };
  if (!isEmailAddress(text)) return { ok: false, error: `"${text.slice(0, 80)}" is not a valid email address.` };
  return { ok: true, email: text };
}

/** @param {unknown} value @param {unknown} [to] @returns {{ ok: true, emails: string[] } | { ok: false, error: string }} */
export function parseCcList(value, to) {
  const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
  const parts = raw.split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
  const seen = new Set([String(to ?? "").trim().toLowerCase()]);
  const emails = [];
  for (const part of parts) {
    if (!isEmailAddress(part)) return { ok: false, error: `"${part.slice(0, 80)}" is not a valid CC email address.` };
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    emails.push(part);
  }
  if (emails.length > MAX_CC) return { ok: false, error: `CC at most ${MAX_CC} addresses.` };
  return { ok: true, emails };
}

function cents(amount) {
  return Math.round((Number(amount) + Number.EPSILON) * 100);
}

export function roundMoney(amount) {
  return Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
}

const REASON_LABEL = { balance: "Balance", overage: "Extra hours or mileage", damage: "Damage charge" };

/** Where a payment might be: the deposit session, the balance session, and each succeeded booking_charges row. */
export function receiptSources(booking, charges) {
  const sources = [];
  const deposit = String(booking?.stripe_deposit_session_id || "").trim();
  if (deposit) sources.push({ label: "Deposit", sessionId: deposit, paymentIntentId: "" });
  const balance = String(booking?.stripe_balance_session_id || "").trim();
  if (balance) sources.push({ label: "Balance", sessionId: balance, paymentIntentId: "" });
  for (const row of Array.isArray(charges) ? charges : []) {
    if (String(row?.status || "") !== "succeeded") continue;
    const sessionId = String(row?.stripe_checkout_session_id || "").trim();
    const paymentIntentId = String(row?.stripe_payment_intent_id || "").trim();
    if (!sessionId && !paymentIntentId) continue;
    // The balance session is on the booking and in booking_charges: read it once.
    if (sessionId && sources.some((source) => source.sessionId === sessionId)) continue;
    sources.push({
      label: REASON_LABEL[String(row?.reason || "")] || "Payment",
      sessionId,
      paymentIntentId,
    });
  }
  return sources;
}

function idOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.id === "string") return value.id;
  return "";
}

async function resolveSource(stripe, source) {
  let intent = null;
  if (source.sessionId.startsWith("cs_")) {
    const session = await stripe.checkout.sessions.retrieve(source.sessionId, {
      expand: ["payment_intent.latest_charge"],
    });
    if (session.payment_status !== "paid") return { skipped: "that checkout was never paid" };
    intent = session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
    if (!intent) {
      const id = idOf(session.payment_intent);
      if (!id) return { skipped: "that checkout has no payment" };
      intent = await stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] });
    }
  } else if (source.paymentIntentId.startsWith("pi_")) {
    intent = await stripe.paymentIntents.retrieve(source.paymentIntentId, { expand: ["latest_charge"] });
  } else {
    return { skipped: "no Stripe id" };
  }
  if (intent.status && intent.status !== "succeeded") return { skipped: `the payment is ${intent.status}` };
  let charge = intent.latest_charge;
  if (typeof charge === "string" && charge) charge = await stripe.charges.retrieve(charge);
  if (!charge || typeof charge !== "object") return { skipped: "no charge on the payment" };
  const url = String(charge.receipt_url || "").trim();
  if (!/^https:\/\/pay\.stripe\.com\//i.test(url)) return { skipped: "Stripe has no receipt link for it" };
  const amountCents = Number(charge.amount_captured ?? charge.amount);
  const refundedCents = Number(charge.amount_refunded || 0);
  return {
    paymentIntentId: idOf(intent),
    url,
    amountUsd: /** @type {number | null} */ (Number.isFinite(amountCents) ? amountCents / 100 : null),
    refundedUsd: refundedCents > 0 ? refundedCents / 100 : 0,
  };
}

/**
 * Look up every receipt link for a booking.
 * @param {any} stripe
 * @param {any} booking
 * @param {any} charges
 * Returns { receipts, problems }. A source that can't be read becomes a
 * problem, not a throw, so the owner sees what is missing before sending.
 */
export async function collectReceipts(stripe, booking, charges) {
  /** @type {{ label: string, amount_usd: number | null, url: string }[]} */
  const receipts = [];
  /** @type {{ label: string, error: string }[]} */
  const problems = [];
  const seen = new Set();
  for (const source of receiptSources(booking, charges)) {
    try {
      const found = await resolveSource(stripe, source);
      if (found.skipped) {
        problems.push({ label: source.label, error: found.skipped });
        continue;
      }
      if (found.paymentIntentId && seen.has(found.paymentIntentId)) continue;
      if (found.paymentIntentId) seen.add(found.paymentIntentId);
      receipts.push({
        label: found.refundedUsd > 0 ? `${source.label} (partly refunded)` : source.label,
        amount_usd: found.amountUsd,
        url: found.url,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stripe lookup failed";
      problems.push({ label: source.label, error: message.slice(0, 160) });
    }
  }
  return { receipts, problems };
}

/** Receipts add up to what the booking says was paid? Used for a warning, never to block. */
export function receiptsCoverPaid(receipts, paidUsd) {
  const paid = Number(paidUsd);
  if (!Number.isFinite(paid)) return true;
  const sum = receipts.reduce((total, r) => total + (Number(r.amount_usd) || 0), 0);
  return cents(sum) === cents(paid);
}
