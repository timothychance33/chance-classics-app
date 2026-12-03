-- Rollback for supabase/migrations/20261203140000_stop_auto_driver_profiles.sql.
--
-- NOT APPLIED. Run by hand in ldhmwuhhejaabsvcyzdo only if Tim agrees.
-- Restores the old rental.handle_new_user() that inserts a driver profile
-- for every new auth.users row. Prefer fixing forward. Data-free: existing
-- profiles are left alone.

CREATE OR REPLACE FUNCTION rental.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'rental', 'public'
AS $function$
BEGIN
  INSERT INTO rental.profiles (id, full_name, role)
  VALUES (NEW.id, COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.email), 'driver')
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$function$;

GRANT EXECUTE ON FUNCTION rental.handle_new_user() TO PUBLIC, anon, authenticated, postgres, service_role;
