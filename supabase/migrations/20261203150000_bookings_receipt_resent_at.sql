-- Log when the owner last used "Resend confirmation & receipt" on a booking.
--
-- NOT APPLIED. Do not run this from a deploy. Apply it by hand in project
-- ldhmwuhhejaabsvcyzdo only after Tim approves. Undo:
--   supabase/rollback/20261203150000_bookings_receipt_resent_at_rollback.sql
--
-- Optional: the button works without this column. site/app/api/bookings/
-- resend-receipt stamps it after the email is accepted, and skips the stamp
-- (the email still sends) while the column does not exist yet.
--
-- Adds a column on rental.bookings. It does not create a table, so there is
-- no new RLS policy to write; rental.bookings already has row level security.
-- Supabase stops auto-granting new objects, so the grant is explicit and
-- narrow: only service_role (the site route) touches it. authenticated gets no
-- grant, so crew and drivers cannot read it, and rental.bookings_for_session
-- lists its columns by name, so the garage view does not pick it up either.

alter table rental.bookings
  add column if not exists receipt_resent_at timestamptz;

comment on column rental.bookings.receipt_resent_at is
  'When the owner last emailed the customer (or a planner) the booking confirmation and Stripe receipts from the garage app. Null means never. Service role only.';

grant select (receipt_resent_at), update (receipt_resent_at) on table rental.bookings to service_role;
