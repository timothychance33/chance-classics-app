import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const mig = read('supabase/migrations/20261203140000_stop_auto_driver_profiles.sql');
const rb = read('supabase/rollback/20261203140000_stop_auto_driver_profiles_rollback.sql');
const dry = read('supabase/dry-run/20261203140000_stop_auto_driver_profiles_checks.sql');
const crew = read('supabase/functions/create-crew-login/index.ts');

for (const [name, sql] of [['migration', mig], ['rollback', rb], ['dry-run', dry]]) {
  assert.match(sql, /NOT APPLIED/, `${name} is marked not applied`);
  assert.doesNotMatch(sql, /\b(delete from|truncate)\b/i, `${name} must not delete data`);
  assert.doesNotMatch(sql, /\b(public|dealer)\.\w+\s*(set|insert|update|drop|alter)/i, `${name} must not change public or dealer objects`);
}

assert.match(mig, /ldhmwuhhejaabsvcyzdo/);
assert.match(mig, /20261203140000_stop_auto_driver_profiles_rollback/);
assert.match(mig, /on_auth_user_created/);
assert.match(mig, /CREATE OR REPLACE FUNCTION rental\.handle_new_user\(\)/);
assert.match(mig, /SECURITY DEFINER/);
assert.match(mig, /SET search_path TO 'rental'/);
assert.match(mig, /s\.active IS TRUE/);
assert.match(mig, /lower\(btrim\(s\.email\)\) = lower\(btrim\(NEW\.email\)\)/);
assert.match(mig, /IF NOT FOUND THEN\s+RETURN NEW;/);
assert.match(mig, /COALESCE\(staff_role, 'driver'\)/);
assert.match(mig, /ON CONFLICT \(id\) DO NOTHING/);
assert.match(mig, /REVOKE ALL ON FUNCTION rental\.handle_new_user\(\) FROM PUBLIC, anon, authenticated, service_role;/);
assert.match(mig, /GRANT EXECUTE ON FUNCTION rental\.handle_new_user\(\) TO postgres, supabase_auth_admin;/);
assert.match(mig, /create-crew-login/);
assert.match(mig, /Speed Shop/);
assert.match(mig, /Motors/);
assert.doesNotMatch(mig, /VALUES \(NEW\.id, COALESCE\(NEW\.raw_user_meta_data->>'full_name', NEW\.email\), 'driver'\)/);
assert.doesNotMatch(mig, /GRANT EXECUTE[^;]*TO (PUBLIC|anon|authenticated)/i);

// Rollback restores the unconditional insert and the old grants.
assert.match(rb, /SET search_path TO 'rental', 'public'/);
assert.match(rb, /VALUES \(NEW\.id, COALESCE\(NEW\.raw_user_meta_data->>'full_name', NEW\.email\), 'driver'\)/);
assert.match(rb, /ON CONFLICT \(id\) DO NOTHING/);
assert.match(rb, /GRANT EXECUTE ON FUNCTION rental\.handle_new_user\(\) TO PUBLIC, anon, authenticated, postgres, service_role;/);
assert.doesNotMatch(rb, /s\.active IS TRUE/);

// Dry run always rolls back and covers both paths.
assert.match(dry, /raise exception 'DRYRUN-ROLLBACK %'/i);
assert.match(dry, /@example\.invalid/);
assert.match(dry, /no_staff_profile_count/);
assert.match(dry, /crew_invite_trigger_profile_count/);
assert.match(dry, /inactive_staff_trigger_profile_count/);
assert.match(dry, /invite_before_fn_insert_count/);
assert.match(dry, /invite_after_fn_insert_count/);
assert.match(dry, /postgres_can_fire_gated_trigger/);
assert.match(dry, /supabase_auth_admin/);
assert.match(dry, /existing_profiles_still_present/);
assert.doesNotMatch(dry, /commit;/i);

// The invite flow already inserts a profile when the trigger did not.
assert.match(crew, /from\("profiles"\)\.select\("id,must_change_pw"\)/);
assert.match(crew, /from\("profiles"\)\.insert\(\{/);
assert.match(crew, /must_change_pw: created/);
assert.match(crew, /auth\.admin\.createUser/);
assert.match(crew, /email_confirm: true/);

console.log('stop-auto-driver-profiles tests passed');
