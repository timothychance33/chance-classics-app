-- Rollback for supabase/migrations/20261203150000_bookings_receipt_resent_at.sql.
--
-- NOT APPLIED. Run by hand in ldhmwuhhejaabsvcyzdo only if Tim agrees.
-- Drops the column and the send times logged in it. The Resend confirmation &
-- receipt button keeps working: the route skips the stamp when the column is missing.

alter table rental.bookings
  drop column if exists receipt_resent_at;
