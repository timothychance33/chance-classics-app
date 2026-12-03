-- Stop auto-creating a Classics rental.profiles driver row for every new
-- auth user on the shared project ldhmwuhhejaabsvcyzdo.
--
-- NOT APPLIED. Do not run this from a deploy. Apply it by hand in project
-- ldhmwuhhejaabsvcyzdo only after Tim approves. Undo:
--   supabase/rollback/20261203140000_stop_auto_driver_profiles_rollback.sql
--
-- Today the auth.users trigger on_auth_user_created runs
-- rental.handle_new_user(), which inserts a driver profile for every new
-- login. Speed Shop (public schema) and Motors (dealer schema) share this
-- Auth database, so a new shop or dealer login, or a scanner account,
-- also gets a Classics driver row. Public sign-up is already off; this
-- closes the trigger itself.
--
-- After this file the trigger still fires, but it only inserts a profile
-- when the new user's email matches an active rental.staff row (case and
-- space insensitive). The role and name come from that staff row. Classics
-- already creates or links the login after saving staff
-- (index.html saveStaff -> create-crew-login). That edge function also
-- inserts a profile if one is missing, so the invite path still works even
-- if the staff row is not active yet, or if an existing login is linked.
--
-- This does not delete or edit existing profiles. It does not change
-- public or dealer schema objects, or Speed Shop / Motors user creation.

CREATE OR REPLACE FUNCTION rental.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'rental'
AS $function$
DECLARE
  staff_name text;
  staff_role text;
BEGIN
  SELECT s.name, NULLIF(btrim(s.role), '')
    INTO staff_name, staff_role
  FROM rental.staff s
  WHERE s.active IS TRUE
    AND s.email IS NOT NULL
    AND lower(btrim(s.email)) = lower(btrim(NEW.email))
  ORDER BY s.created_at
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  INSERT INTO rental.profiles (id, full_name, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', staff_name, NEW.email),
    COALESCE(staff_role, 'driver')
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$function$;

-- Trigger functions are invoked by the table owner (supabase_auth_admin
-- for auth.users). PUBLIC EXECUTE on a SECURITY DEFINER function is a
-- footgun; the trigger only needs the table owner and postgres.
REVOKE ALL ON FUNCTION rental.handle_new_user() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION rental.handle_new_user() TO postgres, supabase_auth_admin;
