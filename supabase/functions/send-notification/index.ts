// ============================================================
// Chance Classics — Send Notification (Supabase Edge Function)
// Live layout: index.ts, shared.ts, quotes.ts, access.mjs (deployed v23).
// The supabase-js import is the npm: specifier live v23 bundled with.
//
// Auth (verify_jwt stays OFF at the gateway):
//   - Signed-in garage admin: Authorization: Bearer <session access token>
//   - booking_receipt (owner "Resend confirmation & receipt"): admin or server job only
//   - Signed-in driver: same header, only types claimed, passed, and offer
//     (offer must go to an active driver on the roster)
//   - Server jobs: header x-notify-secret: <NOTIFY_SECRET>
// The secret is not read from the query string.
//
// Deploy: supabase functions deploy send-notification
//   Settings -> leave "Verify JWT" OFF.
//   Secrets: RESEND_API_KEY, NOTIFY_SECRET, OWNER_EMAIL, FROM_EMAIL, APP_URL
//   SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected automatically.
// ============================================================

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  APP_URL, NOTIFY_SECRET, OWNER_EMAIL, cors, esc, sendEmail,
  bookingBlock, driverBookingBlock, wrap, appButton, payLine, bookingTitle, dayOfContactEmailHtml,
  driverFacingNotes,
} from "./shared.ts";
import { handleQuoteAlternatives, handleQuoteDeclined } from "./quotes.ts";
import { allowNotify, roleTokens, secretMatches } from "./access.mjs";
import { driverPayUsd, offerPayToSend } from "./pay.mjs";
import {
  ownerBookingChangedHtml,
  ownerBookingChangedSubject,
  ownerBookingCreatedHtml,
  ownerBookingCreatedSubject,
  ownerBookingMoneyHtml,
  ownerBookingMoneySubject,
} from "../_shared/owner-booking-email.mjs";
import { ownerQuoteRequestHtml, ownerQuoteRequestSubject } from "../_shared/owner-quote-email.mjs";
import { balancePayHtml, balancePaySubject, balancePayText } from "../_shared/balance-pay-email.mjs";
import {
  cleanReceipts,
  parseCcList,
  parseRecipient,
  receiptHtml,
  receiptSubject,
  receiptText,
} from "../_shared/booking-receipt-email.mjs";
import { DRIVER_BUSY_MESSAGE, driverBusyWith } from "../_shared/driver-availability.mjs";
import { checkinOwnerMail } from "../_shared/car-checkin.mjs";
import { carLabelFor } from "../_shared/car-label.mjs";

function bearerToken(req: Request): string {
  const header = req.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(\S+)/i);
  return match ? match[1] : "";
}

// Returns who is calling ("secret" for a server job, "admin", or "driver"), or
// null when the call is refused.
async function authorize(req: Request, body: any): Promise<"secret" | "admin" | "driver" | null> {
  const type = typeof body?.type === "string" ? body.type : "";
  if (secretMatches(NOTIFY_SECRET, req.headers.get("x-notify-secret") || "")) return "secret";
  // The site server already holds this key for rental writes. It is the
  // fallback when NOTIFY_SECRET is not set on Vercel.
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const token = bearerToken(req);
  if (secretMatches(serviceKey, token)) return "secret";

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  if (!token || !supabaseUrl || !serviceKey) return null;

  const sb = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "rental" },
  });
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data?.user) return null;

  const { data: profile, error: profileError } = await sb
    .from("profiles")
    .select("role")
    .eq("id", data.user.id)
    .maybeSingle();
  if (profileError || !profile) return null;

  const gate = allowNotify({ secretOk: false, roles: roleTokens(profile.role), type });
  if (!gate.ok) return null;

  if (gate.via === "driver" && type === "offer") {
    const email = String(body.driver_email ?? "").trim().toLowerCase();
    if (!email) return null;
    const { data: staff, error: staffError } = await sb.from("staff").select("email,role,active");
    if (staffError || !staff) return null;
    const onRoster = staff.some((row: { email?: string | null; role?: string | null; active?: boolean | null }) =>
      String(row.email ?? "").trim().toLowerCase() === email &&
      roleTokens(row.role).includes("driver") &&
      row.active !== false
    );
    if (!onRoster) return null;
  }
  return gate.via === "driver" ? "driver" : "admin";
}

// Offer and re-offer emails. When the payload includes the booking id, refuse
// to mail a driver who already has an overlapping assigned booking. No id
// (an older app build) still sends, because the date in that payload is formatted.
async function offerSkippedForBusyDriver(driverEmail: string, bookingId: unknown): Promise<boolean> {
  const id = String(bookingId ?? "").trim();
  const email = String(driverEmail ?? "").trim().toLowerCase();
  if (!id || !email) return false;
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return false;
  const sb = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "rental" },
  });
  const { data: booking, error: bookingError } = await sb.from("bookings")
    .select("id,event_date,start_time,end_time,status,driver_id,drive_minutes,mileage_miles,dropoff_drive_minutes,dropoff_mileage_miles")
    .eq("id", id)
    .maybeSingle();
  if (bookingError || !booking) {
    if (bookingError) console.error("offer busy check booking", bookingError.message);
    return false;
  }
  const { data: staff, error: staffError } = await sb.from("staff").select("id,email,role,active");
  if (staffError || !staff) {
    if (staffError) console.error("offer busy check staff", staffError.message);
    return false;
  }
  const driver = staff.find((row: { id?: string; email?: string | null; role?: string | null; active?: boolean | null }) =>
    String(row.email ?? "").trim().toLowerCase() === email &&
    String(row.role ?? "").split(",").map((part) => part.trim()).includes("driver") &&
    row.active
  );
  if (!driver?.id) return false;
  const { data: assigned, error: assignedError } = await sb.from("bookings")
    .select("id,driver_id,event_date,start_time,end_time,status,drive_minutes,mileage_miles,dropoff_drive_minutes,dropoff_mileage_miles")
    .eq("driver_id", driver.id)
    .neq("status", "cancelled");
  if (assignedError || !assigned) {
    if (assignedError) console.error("offer busy check bookings", assignedError.message);
    return false;
  }
  return !!driverBusyWith(driver.id, booking, assigned);
}

// Owner email for a saved check-in. The body is not the email: the row in
// car_checkins is. A stamp stops a second send. A failed send clears it.
async function emailOwnerCarCheckin(req: Request, bookingId: unknown) {
  const id = String(bookingId ?? "").trim();
  if (!id) throw new Error("car_checkin requires booking_id");
  const token = bearerToken(req);
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!token || !supabaseUrl || !serviceKey) return { forbidden: true };
  const sb = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "rental" },
  });
  const { data: userWrap, error: userErr } = await sb.auth.getUser(token);
  if (userErr || !userWrap?.user) return { forbidden: true };
  const user = userWrap.user;
  const { data: profile } = await sb.from("profiles").select("role").eq("id", user.id).maybeSingle();
  const admin = roleTokens(profile?.role).includes("admin");

  const { data: checkin, error: checkinErr } = await sb.from("car_checkins").select("*").eq("booking_id", id).maybeSingle();
  if (checkinErr) throw new Error(checkinErr.message);
  if (!checkin) throw new Error("No check-in for this booking");
  const { data: booking, error: bookingErr } = await sb.from("bookings")
    .select("id,customer_name,event_type,event_date,start_time,end_time,driver_id,car_id,status")
    .eq("id", id)
    .maybeSingle();
  if (bookingErr) throw new Error(bookingErr.message);
  if (!booking) throw new Error("Booking not found");
  const { data: driver } = booking.driver_id
    ? await sb.from("staff").select("id,name,email").eq("id", booking.driver_id).maybeSingle()
    : { data: null };
  if (!admin) {
    const mine = String(user.email ?? "").trim().toLowerCase();
    const theirs = String(driver?.email ?? "").trim().toLowerCase();
    if (!mine || mine !== theirs || driver?.id !== checkin.driver_id) return { forbidden: true };
  }
  if (checkin.owner_notified_at) return { ok: true, skipped: "already_sent" };

  const claimed = await sb.from("car_checkins")
    .update({ owner_notified_at: new Date().toISOString() })
    .eq("id", checkin.id)
    .is("owner_notified_at", null)
    .select("id");
  if (claimed.error) throw new Error(claimed.error.message);
  if (!claimed.data?.length) return { ok: true, skipped: "already_sent" };

  try {
    let carName = "";
    if (checkin.car_id) {
      const { data: car } = await sb.from("cars").select("name").eq("id", checkin.car_id).maybeSingle();
      carName = car?.name || "";
    }
    const { data: photos, error: photoErr } = await sb.from("car_checkin_photos").select("storage_path").eq("checkin_id", checkin.id);
    if (photoErr) throw new Error(photoErr.message);
    const paths = (photos ?? []).map((row: { storage_path?: string | null }) => row.storage_path).filter(Boolean) as string[];
    let urls: string[] = [];
    if (paths.length) {
      const signed = await sb.storage.from("car-checkins").createSignedUrls(paths, 60 * 60 * 24 * 7);
      urls = (signed.data ?? []).map((row: { signedUrl?: string | null }) => row.signedUrl).filter(Boolean) as string[];
    }
    const mail = checkinOwnerMail({
      appUrl: APP_URL,
      carName,
      driverName: driver?.name || "",
      booking,
      checkin,
      photoUrls: urls,
      photoCount: paths.length,
    });
    const result = await sendEmail(OWNER_EMAIL, mail.subject, mail.html, mail.text);
    return { ok: true, result };
  } catch (err) {
    await sb.from("car_checkins").update({ owner_notified_at: null }).eq("id", checkin.id);
    throw err;
  }
}

// What an offered driver would earn, from the saved booking and the roster.
// Null when the booking or the driver's rate can't be read.
async function serverOfferPay(bookingId: unknown, driverEmail: unknown): Promise<number | null> {
  const id = String(bookingId ?? "").trim();
  const email = String(driverEmail ?? "").trim().toLowerCase();
  if (!id || !email) return null;
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return null;
  const sb = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "rental" },
  });
  const { data: booking, error: bookingError } = await sb.from("bookings").select("pay_tier").eq("id", id).maybeSingle();
  if (bookingError || !booking) return null;
  const { data: staff, error: staffError } = await sb.from("staff").select("email,role,active,pay_rate");
  if (staffError || !staff) return null;
  const driver = staff.find((row: { email?: string | null; role?: string | null; active?: boolean | null }) =>
    String(row.email ?? "").trim().toLowerCase() === email &&
    roleTokens(row.role).includes("driver") &&
    row.active !== false
  );
  return driverPayUsd(booking.pay_tier, (driver as { pay_rate?: unknown } | undefined)?.pay_rate);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    if (new URL(req.url).searchParams.has("secret")) {
      console.log("send-notification: ignored secret in the query string");
    }

    const body = await req.json().catch(() => ({}));
    const via = await authorize(req, body);
    if (!via) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401, headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const type = body.type;
    const b = body.booking ?? {};
    // A driver's browser no longer knows other drivers' rates, and a driver
    // session must not choose the pay line. For an offer the server works it
    // out from the saved tier and the recipient's rate.
    const pay = type === "offer"
      ? offerPayToSend({ via, serverPay: await serverOfferPay(body.booking?.id, body.driver_email), bodyPay: body.pay })
      : body.pay;
    const driverName = body.driver_name ?? "Driver";
    const driverEmail = body.driver_email;

    let result;
    if (type === "offer") {
      if (!driverEmail) throw new Error("offer requires driver_email");
      if (await offerSkippedForBusyDriver(driverEmail, b.id)) {
        return new Response(JSON.stringify({ ok: true, skipped: "driver_busy", error: DRIVER_BUSY_MESSAGE }), {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const subject = `New rental available to claim — ${b.event_date ?? ""}`;
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
          <h2 style="color:#6e1d1a">A rental is available for you</h2>
          <p>Hi ${driverName}, a booking has been offered to you. You're next in line — claim it or pass to the next driver.</p>
          ${pay != null ? `<p style="font-size:18px;font-weight:700;color:#3c6b4f">You'd earn $${pay}</p>` : ""}
          <table style="border-collapse:collapse;margin:14px 0">${bookingBlock(b)}</table>
          ${dayOfContactEmailHtml(b)}
          <p><a href="${APP_URL}" style="background:#6e1d1a;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">Open the app to Claim or Pass</a></p>
          <p style="color:#6b6052;font-size:13px">Log in at <a href="${APP_URL}">${APP_URL}</a> with your email and password. On the Schedule tab you'll see this job with Claim and Pass buttons. If you don't claim it, please Pass so it moves to the next driver.</p>
        </div>`;
      result = await sendEmail(driverEmail, subject, html);
    } else if (type === "unavailable") {
      const n = body.notice ?? {};
      const to = body.to;
      if (!to) throw new Error("unavailable requires 'to'");
      const subject = `About your ${n.car_name ?? "car"} request${n.event_date ? ` — ${n.event_date}` : ""}`;
      const altList = Array.isArray(n.alternatives) && n.alternatives.length
        ? `<ul style="margin:10px 0;padding-left:20px">${n.alternatives.map((a: string) => `<li>${a}</li>`).join("")}</ul>`
        : "";
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#21130f">
          <h2 style="color:#6e1d1a">Thanks for reaching out!</h2>
          <p>Hi ${n.customer_name ?? "there"},</p>
          <p>${n.note ? n.note.replace(/\n/g, "<br>") : `Unfortunately ${n.car_name ?? "that car"} is already booked on ${n.event_date ?? "that date"}.`}</p>
          ${altList}
          <p>Just reply to this email and let us know if you'd like more info or a quote for one of these — we'd love to help make your day special.</p>
          <p style="margin-top:18px">Tim Chance<br>Chance Classics<br>(318) 344-5001</p>
        </div>`;
      result = await sendEmail(to, subject, html);
    } else if (type === "quote_reminder") {
      const q = body.quote ?? {};
      const to = body.to;
      if (!to) throw new Error("quote_reminder requires 'to'");
      const bookUrl = body.book_url || "https://chanceclassics.com/book-online?referral=quote_email";
      const money = (n: unknown) => `$${Number(n || 0).toFixed(2)}`;
      const subject = `Still interested? Your Chance Classics quote${q.event_date ? ` — ${q.event_date}` : ""}`;
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#21130f">
          <h2 style="color:#6e1d1a">Just checking in!</h2>
          <p>Hi ${q.customer_name ?? "there"}, we wanted to follow up on the quote we sent for${q.car_name ? ` the ${q.car_name}` : " your event"}${q.event_date ? ` on ${q.event_date}` : ""}.</p>
          ${q.car_name || q.event_location ? `<p><b>${q.car_name ?? ""}</b>${q.event_location ? ` · ${q.event_location}` : ""}</p>` : ""}
          ${q.total ? `<p style="font-size:18px;font-weight:800">Total: ${money(q.total)}</p>` : ""}
          <p>Dates for classic cars can book up quickly, so if you're still interested, we'd love to lock in your date.</p>
          <p><a href="${bookUrl}" style="background:#6e1d1a;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block">Book now</a></p>
          <p style="color:#6b6052;font-size:13px;margin-top:18px">Have questions, or need the quote adjusted? Just reply to this email.</p>
        </div>`;
      result = await sendEmail(to, subject, html);
    } else if (type === "quote") {
      const q = body.quote ?? {};
      const to = body.to;
      if (!to) throw new Error("quote requires 'to'");
      const money = (n: unknown) => `$${Number(n || 0).toFixed(2)}`;
      const bookUrl = body.book_url || "https://chanceclassics.com/book-online?referral=quote_email";
      const lockedBook = String(bookUrl).includes("/book/quote/");
      const lines: string[] = [];
      lines.push(`<tr><td style="padding:6px 14px 6px 0">${esc(q.car_name ?? "Classic car")} — base (up to 2 hours)</td><td style="padding:6px 0;text-align:right">${money(q.base_rate)}</td></tr>`);
      if (q.overage > 0) lines.push(`<tr><td style="padding:6px 14px 6px 0">Additional hours (${esc(q.extra_hours)})</td><td style="padding:6px 0;text-align:right">${money(q.overage)}</td></tr>`);
      if (Number(q.travel) > 0 || lockedBook) lines.push(`<tr><td style="padding:6px 14px 6px 0">Mileage fee (${esc(q.miles)} mi from Benton)</td><td style="padding:6px 0;text-align:right">${money(q.travel)}</td></tr>`);
      if (q.dropoff_mileage_needs_review) {
        lines.push(`<tr><td style="padding:6px 14px 6px 0">Drop-off mileage</td><td style="padding:6px 0;text-align:right">We'll confirm mileage.</td></tr>`);
      } else if (q.dropoff_mileage_miles != null && q.dropoff_mileage_miles !== "" || Number(q.dropoff_mileage_fee) > 0) {
        const dropoffMiles = esc(q.dropoff_mileage_miles ?? "");
        lines.push(`<tr><td style="padding:6px 14px 6px 0">Drop-off mileage (${dropoffMiles} mi from pickup to drop-off)</td><td style="padding:6px 0;text-align:right">${money(q.dropoff_mileage_fee)}</td></tr>`);
      }
      if (Number(q.hotel_fee) > 0) lines.push(`<tr><td style="padding:6px 14px 6px 0">${esc(q.hotel_label || "Overnight driver hotel")}</td><td style="padding:6px 0;text-align:right">${money(q.hotel_fee)}</td></tr>`);
      const customItems = Array.isArray(q.custom_items) ? q.custom_items : [];
      for (const item of customItems) {
        if (!item || typeof item !== "object") continue;
        const label = String((item as { label?: unknown }).label || "").trim();
        if (!label) continue;
        lines.push(`<tr><td style="padding:6px 14px 6px 0">${esc(label)}</td><td style="padding:6px 0;text-align:right">${money((item as { amount?: unknown }).amount)}</td></tr>`);
      }
      lines.push(`<tr><td style="padding:6px 14px 6px 0;border-top:1px solid #ddd">Subtotal</td><td style="padding:6px 0;text-align:right;border-top:1px solid #ddd">${money(q.subtotal)}</td></tr>`);
      if (q.tax_exempt) {
        const cert = String(q.tax_exempt_note || "").trim();
        lines.push(`<tr><td style="padding:6px 14px 6px 0">Tax exempt</td><td style="padding:6px 0;text-align:right">${esc(cert)}</td></tr>`);
      } else {
        lines.push(`<tr><td style="padding:6px 14px 6px 0">Sales tax (10.25%)</td><td style="padding:6px 0;text-align:right">${money(q.tax)}</td></tr>`);
      }
      lines.push(`<tr><td style="padding:8px 14px 8px 0;font-weight:800;font-size:17px">Total</td><td style="padding:8px 0;text-align:right;font-weight:800;font-size:17px">${money(q.total)}</td></tr>`);
      const buttonLabel = lockedBook ? "Book Now" : `Book ${q.car_name ?? "online"}`;
      const reserveNote = lockedBook
        ? `This Book Now link is only for this quote. A $250 deposit holds the car after the payment goes through. The link expires${q.expires ? ` on ${esc(q.expires)}` : ""} and can be used once. Questions? Just reply to this email.`
        : "This quote is an estimate and does not reserve your date. Questions? Just reply to this email.";
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;color:#21130f">
          <h2 style="color:#6e1d1a">Your Chance Classics quote</h2>
          <p>Hi ${esc(q.customer_name ?? "there")}, thank you for your interest! Here is your quote${q.event_date ? ` for ${esc(q.event_date)}` : ""}:</p>
          ${q.car_name ? `<p><b>${esc(q.car_name)}</b>${q.event_location ? ` · ${esc(q.event_location)}` : ""}</p>` : ""}
          <table style="border-collapse:collapse;width:100%;margin:14px 0">${lines.join("")}</table>
          ${q.quote_notes ? `<p style="color:#6b6052">${esc(q.quote_notes)}</p>` : ""}
          ${q.expires ? `<p style="color:#b8862c;font-weight:700;font-size:13px">This quote is valid through ${esc(q.expires)}.</p>` : ""}
          <p style="margin-top:20px">${lockedBook ? "Ready to book? This link checks out only this quote. The $250 deposit is due now." : `Ready to book? Reserve your date for the ${esc(q.car_name ?? "car")} here:`}</p>
          <p><a href="${esc(bookUrl)}" style="background:#6e1d1a;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block">${esc(buttonLabel)}</a></p>
          <p style="color:#6b6052;font-size:13px">Pickups more than 30 miles from Benton are charged $3 per mile for the full distance (trailer transport). The first 10 miles from pickup to drop-off are free. After that, drop-off mileage is $3 per mile, counted round trip, and billed with the balance.</p>
          <p style="color:#6b6052;font-size:13px;margin-top:18px">${reserveNote}</p>
        </div>`;
      result = await sendEmail(to, `Your Chance Classics quote${q.event_date ? ` — ${q.event_date}` : ""}`, html);
    } else if (type === "quote_alternatives") {
      result = await handleQuoteAlternatives(body);
    } else if (type === "quote_declined") {
      result = await handleQuoteDeclined(body);
    } else if (type === "reoffer") {
      if (!driverEmail) throw new Error("reoffer requires driver_email");
      if (await offerSkippedForBusyDriver(driverEmail, b.id)) {
        return new Response(JSON.stringify({ ok: true, skipped: "driver_busy", error: DRIVER_BUSY_MESSAGE }), {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const subject = `🏷️ New pay rate! Rental up for grabs — ${b.event_date ?? ""}`;
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
          <h2 style="color:#b8862c">Check out this booking — now with a new pay rate!</h2>
          <p>Hi ${driverName}, this rental is open to <b>all drivers</b> — first to claim it gets it.</p>
          ${pay != null ? `<p style="font-size:20px;font-weight:800;color:#3c6b4f">Now paying $${pay}</p>` : ""}
          <table style="border-collapse:collapse;margin:14px 0">${bookingBlock(b)}</table>
          ${dayOfContactEmailHtml(b)}
          <p><a href="${APP_URL}" style="background:#6e1d1a;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">Claim it before someone else does</a></p>
        </div>`;
      result = await sendEmail(driverEmail, subject, html);
    } else if (type === "claimed" || type === "passed") {
      const verb = type === "claimed" ? "claimed" : "passed on";
      const subject = `${driverName} ${verb} a booking — ${b.event_date ?? ""}`;
      const html = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
          <h2 style="color:#6e1d1a">${driverName} ${verb} a booking</h2>
          <table style="border-collapse:collapse;margin:14px 0">${bookingBlock(b)}</table>
          ${type === "passed" ? `<p style="color:#6b6052">It's been offered to the next driver in line.</p>` : ""}
          <p><a href="${APP_URL}">Open the app</a></p>
        </div>`;
      result = await sendEmail(OWNER_EMAIL, subject, html);
    } else if (type === "booking_updated") {
      if (!driverEmail) {
        console.log("booking_updated skipped: no driver_email");
        return new Response(JSON.stringify({ ok: true, skipped: "no_email" }), {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const changes = Array.isArray(body.changes) ? body.changes : [];
      const changeRows = changes.length
        ? `<table style="border-collapse:collapse;margin:12px 0">${
          changes.map((c: { label?: string; from?: string; to?: string }) => {
            const notes = String(c.label || "").trim().toLowerCase() === "notes";
            const from = notes ? driverFacingNotes(c.from) : c.from;
            const to = notes ? driverFacingNotes(c.to) : c.to;
            if (notes && from === to) return "";
            return `<tr><td style="padding:4px 12px 4px 0;color:#6b6052;font-size:13px;vertical-align:top">${esc(c.label)}</td><td style="padding:4px 0;font-size:14px"><s style="color:#9aa7b4">${esc(from)}</s> → <b>${esc(to)}</b></td></tr>`;
          }).join("")
        }</table>`
        : "";
      const subject = body.subject || `Booking updated: ${bookingTitle(b)}`;
      const html = wrap(`
        <h2 style="color:#6e1d1a">This booking changed</h2>
        <p>Hi ${esc(driverName)}, a job on your schedule was updated. Here's what changed — you don't have to open the app to see the new plan.</p>
        ${changeRows}
        ${payLine(pay)}
        <table style="border-collapse:collapse;margin:14px 0">${driverBookingBlock(b)}</table>
        ${dayOfContactEmailHtml(b)}
        ${appButton("Open the app")}
      `);
      result = await sendEmail(driverEmail, subject, html);
    } else if (type === "booking_assigned") {
      if (!driverEmail) {
        console.log("booking_assigned skipped: no driver_email");
        return new Response(JSON.stringify({ ok: true, skipped: "no_email" }), {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const subject = body.subject || `You're on a booking: ${bookingTitle(b)}`;
      const html = wrap(`
        <h2 style="color:#6e1d1a">You're on this booking</h2>
        <p>Hi ${esc(driverName)}, this job was assigned to you.</p>
        ${payLine(pay)}
        <table style="border-collapse:collapse;margin:14px 0">${driverBookingBlock(b)}</table>
        ${dayOfContactEmailHtml(b)}
        ${appButton("Open the app")}
      `);
      result = await sendEmail(driverEmail, subject, html);
    } else if (type === "booking_unassigned") {
      if (!driverEmail) {
        console.log("booking_unassigned skipped: no driver_email");
        return new Response(JSON.stringify({ ok: true, skipped: "no_email" }), {
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const subject = body.subject || `You're off a booking: ${bookingTitle(b)}`;
      const html = wrap(`
        <h2 style="color:#6e1d1a">You're no longer on this booking</h2>
        <p>Hi ${esc(driverName)}, you were taken off this job. You don't need to show up for it.</p>
        <table style="border-collapse:collapse;margin:14px 0">${driverBookingBlock(b)}</table>
        ${dayOfContactEmailHtml(b)}
        ${appButton("Open the app")}
      `);
      result = await sendEmail(driverEmail, subject, html);
    } else if (type === "balance_pay") {
      const to = body.to;
      if (!to) throw new Error("balance_pay requires to");
      const payMail = {
        firstName: body.customer_name,
        eventDate: body.event_date,
        car: body.car_name,
        amount: body.amount,
        payUrl: body.pay_url,
        eventType: body.event_type,
        startTime: body.start_time,
        endTime: body.end_time,
        pickup: body.pickup_location,
        dropoff: body.return_location,
        taxExempt: body.tax_exempt === true,
        mondayReminder: body.monday_reminder === true,
        today: typeof body.today === "string" ? body.today : "",
        hotelLine: (String(body.notes || "").match(/^Overnight driver hotel:\s*(.+)$/im) || [])[1] || "",
      };
      const subject = balancePaySubject(body.event_date);
      result = await sendEmail(to, subject, balancePayHtml(payMail), balancePayText(payMail));
    } else if (type === "booking_receipt") {
      // Owner or server job only (allowNotify refuses a driver). Customer
      // payment amounts and Stripe receipt links go out in this one.
      if (via === "driver") {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 403, headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const recipient = parseRecipient(body.to);
      if (!recipient.ok) throw new Error(recipient.error);
      const cc = parseCcList(body.cc, recipient.email);
      if (!cc.ok) throw new Error(cc.error);
      const receipts = cleanReceipts(body.receipts);
      if (!receipts.length) throw new Error("booking_receipt requires at least one Stripe receipt link");
      if (!b.id) throw new Error("booking_receipt requires booking id");
      const mail = {
        booking: { ...b, car_name: carLabelFor(b.car) || b.car_name },
        greeting_name: body.greeting_name,
        total_usd: body.total_usd,
        paid_usd: body.paid_usd,
        balance_usd: body.balance_usd,
        tax_exempt: body.tax_exempt === true,
        receipts,
      };
      result = await sendEmail(recipient.email, receiptSubject(b), receiptHtml(mail), receiptText(mail), { cc: cc.emails });
    } else if (type === "booking_created") {
      if (!b.id) throw new Error("booking_created requires booking id");
      const subject = ownerBookingCreatedSubject(b);
      const html = ownerBookingCreatedHtml(b, APP_URL);
      result = await sendEmail(OWNER_EMAIL, subject, html);
    } else if (type === "booking_changed") {
      if (!b.id) throw new Error("booking_changed requires booking id");
      const subject = ownerBookingChangedSubject(b, body.changes);
      const html = ownerBookingChangedHtml(b, body.changes, APP_URL);
      result = await sendEmail(OWNER_EMAIL, subject, html);
    } else if (type === "booking_money") {
      if (!b.id) throw new Error("booking_money requires booking id");
      const subject = ownerBookingMoneySubject(b, body.money);
      const html = ownerBookingMoneyHtml(b, body.money, APP_URL);
      result = await sendEmail(OWNER_EMAIL, subject, html);
    } else if (type === "car_checkin") {
      const sent = await emailOwnerCarCheckin(req, body.booking_id);
      if (sent.forbidden) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 403, headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      result = sent;
    } else if (type === "quote_request") {
      const q = body.quote ?? {};
      if (!q.customer_name && !q.service_name) throw new Error("quote_request requires a quote");
      const subject = ownerQuoteRequestSubject(q);
      const html = ownerQuoteRequestHtml(q, APP_URL);
      result = await sendEmail(OWNER_EMAIL, subject, html);
    } else {
      throw new Error("unknown type");
    }

    return new Response(JSON.stringify({ ok: true, result }), {
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("send-notification error:", e);
    return new Response(JSON.stringify({ error: String((e as Error)?.message ?? e) }), {
      status: 500, headers: { ...cors, "Content-Type": "application/json" },
    });
  }
});
