import { NextResponse } from "next/server";
import Stripe from "stripe";
import { authorizeCharge, chargeCors } from "@/lib/charge-auth";
import { collectReceipts, parseCcList, parseRecipient, receiptsCoverPaid, roundMoney } from "@/lib/booking-receipt.mjs";
import { bookingIsTaxExempt } from "@/lib/customer-amount.mjs";
import { emailCustomerBookingReceipt } from "@/lib/owner-booking-notify";
import { rentalDb } from "@/lib/rental-db";

export const runtime = "nodejs";

// Owner only. Customer payment amounts and Stripe receipt links go out in this
// email, so authorizeCharge (signed-in admin, or a server secret) gates it and
// the edge function checks the caller again. Staff and drivers get a 401.
const COLUMNS =
  "id,customer_name,customer_email,event_type,event_date,start_time,end_time,pickup_location,return_location,car_id,status,notes,total_usd,amount_paid_usd,payment_status,tax_exempt,stripe_deposit_session_id,stripe_balance_session_id";
const OPTIONAL_COLUMNS = ["tax_exempt", "stripe_deposit_session_id", "stripe_balance_session_id"];

function json(request: Request, body: unknown, status = 200) {
  const headers = chargeCors(request);
  headers.set("Content-Type", "application/json");
  return new NextResponse(JSON.stringify(body), { status, headers });
}

function failureText(error: unknown) {
  if (error instanceof Error) {
    const message = error.message ? `${error.name}: ${error.message}` : error.name;
    return message.slice(0, 300);
  }
  return "The receipt could not be sent.";
}

export async function OPTIONS(request: Request) {
  try {
    return new NextResponse(null, { status: 204, headers: chargeCors(request) });
  } catch (error) {
    console.error("bookings/resend-receipt OPTIONS failed", error);
    return json(request, { error: failureText(error) }, 500);
  }
}

export async function POST(request: Request) {
  try {
    return await handlePost(request);
  } catch (error) {
    console.error("bookings/resend-receipt POST failed", error);
    return json(request, { error: failureText(error) }, 500);
  }
}

type Db = NonNullable<ReturnType<typeof rentalDb>>;

async function loadBooking(db: Db, bookingId: string) {
  let columns = COLUMNS.split(",");
  for (let attempt = 0; attempt <= OPTIONAL_COLUMNS.length; attempt += 1) {
    const loaded = await db.from("bookings").select(columns.join(",")).eq("id", bookingId).maybeSingle();
    if (!loaded.error) return { row: loaded.data as Record<string, unknown> | null, error: "" };
    const message = loaded.error.message || "";
    const missing = OPTIONAL_COLUMNS.find((name) => columns.includes(name) && message.includes(name));
    if (!missing) return { row: null, error: message || "The booking could not be loaded." };
    columns = columns.filter((name) => name !== missing);
  }
  return { row: null, error: "The booking could not be loaded." };
}

async function loadCharges(db: Db, bookingId: string) {
  const loaded = await db
    .from("booking_charges")
    .select("reason,status,stripe_payment_intent_id,stripe_checkout_session_id")
    .eq("booking_id", bookingId);
  // An older database without the table just has no card charges to list.
  if (loaded.error) return [];
  return loaded.data || [];
}

function money(value: unknown) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? roundMoney(n) : null;
}

async function handlePost(request: Request) {
  const auth = await authorizeCharge(request);
  if (!auth.ok) {
    const error = auth.status === 401 ? "Sign in as the owner to resend a confirmation and receipt." : auth.error;
    return json(request, { error }, auth.status);
  }
  const db = rentalDb();
  if (!db) return json(request, { error: "The booking calendar isn’t connected." }, 503);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(request, { error: "The form could not be read." }, 400);
  }
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const bookingId = String(raw.bookingId || raw.booking_id || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) return json(request, { error: "Missing booking." }, 400);
  const preview = raw.preview === true;

  const loaded = await loadBooking(db, bookingId);
  if (loaded.error) return json(request, { error: loaded.error }, 500);
  if (!loaded.row) return json(request, { error: "Booking not found." }, 404);
  const row = loaded.row;

  const to = parseRecipient(raw.to ?? row.customer_email);
  if (!to.ok) return json(request, { error: to.error }, 400);
  const cc = parseCcList(raw.cc, to.email);
  if (!cc.ok) return json(request, { error: cc.error }, 400);
  if (String(row.status || "").toLowerCase() === "cancelled") {
    return json(request, { error: "This booking is cancelled, so no confirmation was sent." }, 409);
  }

  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) return json(request, { error: "Payments are not connected, so Stripe receipts can’t be looked up." }, 503);
  const stripe = new Stripe(secret);
  const found = await collectReceipts(stripe, row, await loadCharges(db, bookingId));
  const total = money(row.total_usd);
  const paid = money(row.amount_paid_usd) ?? 0;
  const balance = total == null ? null : Math.max(0, roundMoney(total - paid));
  const summary = {
    to: to.email,
    cc: cc.emails,
    receipts: found.receipts.map((r: { label: string; amount_usd: number | null }) => ({ label: r.label, amountUsd: r.amount_usd })),
    problems: found.problems,
    totalUsd: total,
    paidUsd: paid,
    balanceUsd: balance,
    receiptsMatchPaid: receiptsCoverPaid(found.receipts, paid),
  };
  if (!found.receipts.length) {
    const why = found.problems.length ? ` (${found.problems.map((p: { label: string; error: string }) => `${p.label}: ${p.error}`).join("; ")})` : "";
    return json(request, { ...summary, error: `No Stripe receipt link was found for this booking${why}.` }, 422);
  }
  if (preview) return json(request, { ok: true, preview: true, ...summary });

  // Name, year, make and model: the edge function turns them into the public
  // label ("Phyllis — 1941 Buick Super"), same as the day-before email.
  let car: { name?: string | null; year?: number | null; make?: string | null; model?: string | null } = {};
  if (row.car_id) {
    const loadedCar = await db.from("cars").select("name,year,make,model").eq("id", String(row.car_id)).maybeSingle();
    if (!loadedCar.error && loadedCar.data) car = loadedCar.data;
  }
  const customerEmail = String(row.customer_email || "").trim().toLowerCase();
  const toCustomer = customerEmail !== "" && customerEmail === to.email.toLowerCase();
  const mailed = await emailCustomerBookingReceipt({
    to: to.email,
    cc: cc.emails,
    booking: {
      id: row.id,
      event_type: row.event_type || "",
      event_date: row.event_date || "",
      start_time: row.start_time || "",
      end_time: row.end_time || "",
      car_name: String(car.name || ""),
      car,
      pickup_location: row.pickup_location || "",
      return_location: row.return_location || "",
    },
    greetingName: toCustomer ? String(row.customer_name || "") : "",
    totalUsd: total,
    paidUsd: paid,
    balanceUsd: balance,
    taxExempt: bookingIsTaxExempt(row),
    receipts: found.receipts,
  });
  if (!mailed.ok) return json(request, { ...summary, error: mailed.error || "The email did not send." }, 502);

  // Log the send. A database without the column yet still sent the email.
  const sentAt = new Date().toISOString();
  let logWarning = "";
  const stamped = await db.from("bookings").update({ receipt_resent_at: sentAt }).eq("id", bookingId);
  if (stamped.error && !/receipt_resent_at/i.test(stamped.error.message || "")) logWarning = stamped.error.message;
  return json(request, {
    ok: true,
    ...summary,
    sentAt,
    resendMessageId: mailed.resendMessageId,
    ...(logWarning ? { logWarning } : {}),
  });
}
