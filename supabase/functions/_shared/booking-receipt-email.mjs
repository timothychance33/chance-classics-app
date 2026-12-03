// Customer "booking confirmation and receipt" email, sent by the owner's
// "Resend confirmation & receipt" button. No secrets and no network.
// send-notification (type booking_receipt) and node tests import this.
//
// The receipt links are Stripe-hosted pages (charge.receipt_url). The site
// route looks them up with the Stripe key and passes them in; this file only
// formats them, and refuses any link that is not a Stripe receipt page.

import { bookingWhen, formatMoney } from "./owner-booking-email.mjs";

export const BUSINESS_PHONE = "(318) 344-5001";
export const MAX_CC = 3;
const RECEIPT_URL = /^https:\/\/pay\.stripe\.com\/[^\s"'<>]+$/i;
const EMAIL = /^[^\s@,;<>()"'\\]+@[^\s@,;<>()"'\\]+\.[^\s@,;<>()"'\\]{2,}$/;

function esc(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  }[char]));
}

function oneLine(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function isEmailAddress(value) {
  const text = String(value ?? "").trim();
  return text.length <= 254 && EMAIL.test(text);
}

/**
 * One recipient. Returns { ok, email } or { ok:false, error }.
 * @param {unknown} value
 * @returns {{ ok: true, email: string } | { ok: false, error: string }}
 */
export function parseRecipient(value) {
  const text = String(value ?? "").trim();
  if (!text) return { ok: false, error: "Enter an email address to send to." };
  if (!isEmailAddress(text)) return { ok: false, error: `"${text.slice(0, 80)}" is not a valid email address.` };
  return { ok: true, email: text };
}

/**
 * Optional CC list: commas, semicolons or spaces between addresses. Duplicates and the main recipient are dropped.
 * @param {unknown} value
 * @param {unknown} [to]
 * @returns {{ ok: true, emails: string[] } | { ok: false, error: string }}
 */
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

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "Saturday, February 27, 2027" from a YYYY-MM-DD date. Empty when there is no date. */
export function longEventDate(isoDate) {
  const match = String(isoDate ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return `${DAYS[dt.getUTCDay()]}, ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${match[1]}`;
}

function firstName(name) {
  return oneLine(name).split(" ")[0] || "";
}

function moneyOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** Only Stripe receipt pages, each with a label and an amount when known. */
export function cleanReceipts(receipts) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(receipts) ? receipts : []) {
    const url = String(item?.url ?? "").trim();
    if (!RECEIPT_URL.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({
      label: oneLine(item?.label) || "Payment",
      amount: moneyOrNull(item?.amount_usd ?? item?.amount),
      url,
    });
  }
  return out;
}

export function receiptSubject(booking) {
  const date = longEventDate(booking?.event_date);
  return date
    ? `Your Chance Classics booking confirmation and receipt — ${date}`
    : "Your Chance Classics booking confirmation and receipt";
}

function detailRows(input) {
  const b = input?.booking ?? {};
  const rows = [
    ["Date", longEventDate(b.event_date)],
    ["Time", bookingWhen(b)],
    ["Event", oneLine(b.event_type)],
    ["Car", oneLine(b.car_name)],
    ["Pickup", oneLine(b.pickup_location)],
    ["Drop-off", oneLine(b.return_location)],
  ];
  return rows.filter(([, value]) => value);
}

function moneyRows(input) {
  const total = moneyOrNull(input?.total_usd);
  const paid = moneyOrNull(input?.paid_usd);
  const balance = moneyOrNull(input?.balance_usd);
  const rows = [];
  if (total != null) rows.push(["Total", formatMoney(total)]);
  if (paid != null) rows.push(["Amount paid", formatMoney(paid)]);
  if (balance != null) rows.push(["Balance due", formatMoney(balance)]);
  return rows;
}

function taxLine(input) {
  if (moneyOrNull(input?.total_usd) == null) return "";
  return input?.tax_exempt === true
    ? "Tax exempt."
    : "The total includes 10.25% sales tax.";
}

function balanceLine(input) {
  const balance = moneyOrNull(input?.balance_usd);
  if (balance == null) return "";
  if (balance <= 0) return "Your booking is paid in full.";
  return `Your remaining balance of ${formatMoney(balance)} is due the day before your event.`;
}

function greeting(input) {
  const name = firstName(input?.greeting_name);
  return name ? `Hi ${name},` : "Hello,";
}

const INTRO = "Here is the confirmation for your Chance Classics booking, along with your payment receipt.";

export function receiptHtml(input) {
  const details = detailRows(input)
    .map(([label, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#6b6052;font-size:13px;vertical-align:top">${esc(label)}</td><td style="padding:4px 0;font-weight:600">${esc(value)}</td></tr>`)
    .join("");
  const money = moneyRows(input)
    .map(([label, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#6b6052;font-size:13px">${esc(label)}</td><td style="padding:4px 0;font-weight:700">${esc(value)}</td></tr>`)
    .join("");
  const receipts = cleanReceipts(input?.receipts);
  const receiptList = receipts.length
    ? `<p style="margin:16px 0 6px;font-weight:700">Receipt${receipts.length === 1 ? "" : "s"}</p>${receipts
      .map((r) => `<p style="margin:0 0 8px"><a href="${esc(r.url)}" style="color:#6e1d1a">${esc(r.label)}${r.amount != null ? ` — ${esc(formatMoney(r.amount))}` : ""}: view Stripe receipt</a></p>`)
      .join("")}`
    : "";
  const note = [taxLine(input), balanceLine(input)].filter(Boolean).join(" ");
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#21130f">
    <p>${esc(greeting(input))}</p>
    <p>${esc(INTRO)}</p>
    <h2 style="color:#6e1d1a;margin:18px 0 6px">Booking confirmation</h2>
    ${details ? `<table style="border-collapse:collapse;margin:8px 0">${details}</table>` : ""}
    ${money ? `<table style="border-collapse:collapse;margin:8px 0">${money}</table>` : ""}
    ${note ? `<p style="font-size:14px">${esc(note)}</p>` : ""}
    ${receiptList}
    <p>If you have any questions at all, just reply to this email or give us a call at ${esc(BUSINESS_PHONE)}.</p>
    <p>Thank you!<br>Tim Chance<br>Chance Classics</p>
  </div>`;
}

export function receiptText(input) {
  const lines = [greeting(input), "", INTRO, "", "BOOKING CONFIRMATION"];
  for (const [label, value] of detailRows(input)) lines.push(`${label}: ${value}`);
  const money = moneyRows(input);
  if (money.length) {
    lines.push("");
    for (const [label, value] of money) lines.push(`${label}: ${value}`);
  }
  const note = [taxLine(input), balanceLine(input)].filter(Boolean).join(" ");
  if (note) lines.push("", note);
  const receipts = cleanReceipts(input?.receipts);
  if (receipts.length) {
    lines.push("", receipts.length === 1 ? "RECEIPT" : "RECEIPTS");
    for (const r of receipts) {
      lines.push(`${r.label}${r.amount != null ? ` — ${formatMoney(r.amount)}` : ""}`, r.url);
    }
  }
  lines.push(
    "",
    `If you have any questions at all, just reply to this email or give us a call at ${BUSINESS_PHONE}.`,
    "",
    "Thank you!",
    "Tim Chance",
    "Chance Classics",
  );
  return lines.join("\n");
}
