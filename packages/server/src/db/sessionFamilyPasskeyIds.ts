/**
 * The passkey_use_ids migration (drizzle/0847_passkey_use_ids.sql) added
 * `session_families.sign_in_passkey_id` / `step_up_passkey_id` with no
 * backfill. A family created before this instant may have used a passkey
 * without recording which one, so removing a passkey treats it as "old"
 * (sessionService webFamiliesThatUsedPasskey): whatever happened to it
 * later, it is ended when it was last verified with a passkey, or has
 * stepped up with one since, unless that was before the removed passkey was
 * registered. It must be at or after the deploy of the release that writes
 * the columns, so it is set well past the expected deploy: a family created
 * between the deploy and this instant is treated as old too, which only
 * signs out more (it never keeps a sign-in that used the removed passkey).
 * A family created after it with `sign_in_passkey_id` NULL signed in
 * without a passkey.
 *
 * Deletable (with the legacy branch it guards) once no family created before
 * it can still be alive. The longest lifetime is a `full` sign-in's refresh
 * token, 30 days (sessionService refreshLifetimeMs; a device login's is 7),
 * but each refresh starts a new 30-day window and a family has no absolute
 * age limit, so a sign-in that keeps refreshing outlives any fixed date.
 * Delete it once this finds nothing:
 *   SELECT count(*) FROM session_families
 *   WHERE scope = 'full' AND revoked_at IS NULL AND retired_at IS NULL
 *     AND created_at < '2026-12-31T00:00:00Z'
 *     AND EXISTS (SELECT 1 FROM sessions s WHERE s.family_id = session_families.id AND s.expires_at > now());
 */
export const SESSION_FAMILY_PASSKEY_IDS_CUTOFF = new Date("2026-12-31T00:00:00Z");
