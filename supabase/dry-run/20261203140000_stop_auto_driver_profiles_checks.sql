-- Checks for 20261203140000_stop_auto_driver_profiles.sql.
--
-- NOT APPLIED. This script is a check only.
-- Always rolls back: the last statement raises DRYRUN-ROLLBACK with the
-- results, so nothing here is kept, including the function replace, the
-- test auth users, the test staff row, and any profiles those inserts made.
--
-- Dry run before applying: send the migration file and this file together,
-- in that order, in one SQL call. After applying: run this file alone.
--
-- Creates only clearly fake @example.invalid emails. It never prints a
-- password or touches existing staff, profiles, or logins.

CREATE FUNCTION pg_temp.add_auth_user(p_id uuid, p_email text, p_name text)
RETURNS void
LANGUAGE plpgsql
AS $fn$
DECLARE
  inst uuid;
BEGIN
  SELECT instance_id INTO inst FROM auth.users LIMIT 1;
  INSERT INTO auth.users (
    instance_id, id, aud, role, email,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at,
    confirmation_token, email_change, email_change_token_new, recovery_token
  ) VALUES (
    COALESCE(inst, '00000000-0000-0000-0000-000000000000'),
    p_id,
    'authenticated',
    'authenticated',
    p_email,
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('full_name', p_name),
    now(),
    now(),
    '',
    '',
    '',
    ''
  );
END;
$fn$;

CREATE FUNCTION pg_temp.stop_auto_profile_checks() RETURNS text
LANGUAGE plpgsql
AS $chk$
DECLARE
  r jsonb := '{}'::jsonb;
  no_staff_id uuid := '00000000-0000-4000-8000-000000000001';
  crew_id uuid := '00000000-0000-4000-8000-000000000002';
  inactive_id uuid := '00000000-0000-4000-8000-000000000003';
  invite_id uuid := '00000000-0000-4000-8000-000000000004';
  staff_id uuid := '00000000-0000-4000-8000-000000000011';
  inactive_staff_id uuid := '00000000-0000-4000-8000-000000000012';
  n int;
  prof_name text;
  prof_role text;
  grant_list jsonb;
  still_works boolean;
BEGIN
  -- 1) A new auth user with no rental.staff row (Speed Shop / Motors /
  -- scanner style) must not get a Classics profile.
  PERFORM pg_temp.add_auth_user(no_staff_id, 'dryrun-nostaff-20261203@example.invalid', 'Dry Run No Staff');
  SELECT count(*) INTO n FROM rental.profiles WHERE id = no_staff_id;
  r := r || jsonb_build_object('no_staff_profile_count', n);

  -- 2) Crew-invite path: an active staff row already exists (saveStaff
  -- writes staff first), then the login is created. The trigger should
  -- insert a profile using the staff role.
  INSERT INTO rental.staff (id, name, role, email, active)
  VALUES (staff_id, 'Dry Run Crew', 'driver,mechanic', '  DryRun-Crew-20261203@example.invalid ', true);
  -- Inserts run as the SQL role (postgres in the dashboard / MCP). The
  -- catalog grant check below confirms supabase_auth_admin has EXECUTE so
  -- Auth can still fire the trigger; this session cannot SET ROLE to it.
  PERFORM pg_temp.add_auth_user(crew_id, 'dryrun-crew-20261203@example.invalid', 'Dry Run Crew Meta');
  still_works := true;
  SELECT count(*), min(full_name), min(role)
    INTO n, prof_name, prof_role
  FROM rental.profiles WHERE id = crew_id;
  r := r || jsonb_build_object(
    'crew_invite_trigger_profile_count', n,
    'crew_invite_profile_name', prof_name,
    'crew_invite_profile_role', prof_role,
    'postgres_can_fire_gated_trigger', still_works
  );

  -- 3) An inactive staff email must not get a trigger-created profile.
  INSERT INTO rental.staff (id, name, role, email, active)
  VALUES (inactive_staff_id, 'Dry Run Inactive', 'driver', 'dryrun-inactive-20261203@example.invalid', false);
  PERFORM pg_temp.add_auth_user(inactive_id, 'dryrun-inactive-20261203@example.invalid', 'Dry Run Inactive');
  SELECT count(*) INTO n FROM rental.profiles WHERE id = inactive_id;
  r := r || jsonb_build_object('inactive_staff_trigger_profile_count', n);

  -- 4) create-crew-login path: no matching staff, trigger makes nothing,
  -- then the edge function inserts the profile itself.
  PERFORM pg_temp.add_auth_user(invite_id, 'dryrun-invite-20261203@example.invalid', 'Dry Run Invite');
  SELECT count(*) INTO n FROM rental.profiles WHERE id = invite_id;
  r := r || jsonb_build_object('invite_before_fn_insert_count', n);
  INSERT INTO rental.profiles (id, full_name, role, must_change_pw)
  VALUES (invite_id, 'Dry Run Invite', 'admin', true);
  SELECT count(*), min(role) INTO n, prof_role FROM rental.profiles WHERE id = invite_id;
  r := r || jsonb_build_object(
    'invite_after_fn_insert_count', n,
    'invite_after_fn_role', prof_role
  );

  -- 5) Existing live profiles are untouched by this dry run's function
  -- replace (we never delete or update them).
  SELECT count(*) INTO n FROM rental.profiles
   WHERE id NOT IN (no_staff_id, crew_id, inactive_id, invite_id);
  r := r || jsonb_build_object('existing_profiles_still_present', n);

  -- 6) Catalog: the live trigger is still the same name, and EXECUTE is
  -- not granted to login roles after the migration.
  r := r || jsonb_build_object('trigger_def', (
    SELECT pg_get_triggerdef(t.oid)
    FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
    WHERE n.nspname = 'auth' AND c.relname = 'users' AND t.tgname = 'on_auth_user_created'
  ));
  SELECT coalesce(jsonb_agg(grantee || ':' || privilege_type ORDER BY grantee, privilege_type), '[]'::jsonb)
    INTO grant_list
  FROM information_schema.routine_privileges
  WHERE routine_schema = 'rental' AND routine_name = 'handle_new_user'
    AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'postgres', 'supabase_auth_admin');
  r := r || jsonb_build_object('function_execute_grants', grant_list);

  RETURN r::text;
END;
$chk$;

DO $dry$
BEGIN
  RAISE EXCEPTION 'DRYRUN-ROLLBACK %', pg_temp.stop_auto_profile_checks();
END
$dry$;
