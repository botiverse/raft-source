import { sql, type SQL } from "drizzle-orm";
import { passkeyUseIdsMigration } from "./schema";

/**
 * The passkey_use_ids migration (drizzle/0847_passkey_use_ids.sql) added
 * `session_families.sign_in_passkey_id` / `step_up_passkey_id` with no
 * backfill. A family created before the cut-off may have used a passkey
 * without recording which one, so removing a passkey treats it as "old"
 * (sessionService webFamiliesThatUsedPasskey): whatever happened to it
 * later, it is ended when it was last verified with a passkey, or has
 * stepped up with one since, unless that was before the removed passkey was
 * registered. A family created after it with `sign_in_passkey_id` NULL
 * signed in without a passkey.
 *
 * The cut-off belongs to the database, not to a release calendar: when
 * recording reached it (`passkey_use_ids_migration.ran_at`, written by
 * drizzle/0916_passkey_use_ids_migration.sql), plus
 * SESSION_FAMILY_PASSKEY_IDS_ROLLOUT_MARGIN for the replicas of the release
 * before, which still create families without the columns until the rolling
 * deploy ends. The margin assumes the new server starts within a day of the
 * migration: a database migrated first and upgraded days later, coming from a
 * release before 0847, gets sign-ins made by the old server in between that
 * count as new (the release notes tell self-hosters to start the new server
 * with the migration).
 * It is never before SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR,
 * the fixed date it used to be, so a database that upgraded before that keeps
 * exactly the cut-off it had. A later cut-off only signs out more: it never
 * keeps a sign-in that used the removed passkey.
 *
 * Deletable (with the legacy branch it guards and the table) once no family
 * created before it can still be alive. The longest lifetime is a `full`
 * sign-in's refresh token, 30 days (sessionService refreshLifetimeMs; a
 * device login's is 7), but each refresh starts a new 30-day window and a
 * family has no absolute age limit, so a sign-in that keeps refreshing
 * outlives any fixed date. On every database that runs the server, delete it
 * once this finds nothing:
 *   SELECT count(*) FROM session_families
 *   WHERE scope = 'full' AND revoked_at IS NULL AND retired_at IS NULL
 *     AND created_at < GREATEST((SELECT max(ran_at) FROM passkey_use_ids_migration) + interval '1 day', '2026-12-31T00:00:00Z')
 *     AND EXISTS (SELECT 1 FROM sessions s WHERE s.family_id = session_families.id AND s.expires_at > now());
 */
export const SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR = new Date("2026-12-31T00:00:00Z");
export const SESSION_FAMILY_PASSKEY_IDS_ROLLOUT_MARGIN = "1 day";

/**
 * The cut-off above, as a SQL timestamptz read from this database. max()
 * takes the latest row if a restored or merged dump ever holds two (a later
 * cut-off only signs out more). GREATEST skips NULL, so without the row
 * (never: the runtime role cannot delete it) it would be the floor.
 */
export function sessionFamilyPasskeyIdsCutoff(): SQL {
  return sql`GREATEST(
    (SELECT max(${passkeyUseIdsMigration.ranAt}) FROM ${passkeyUseIdsMigration}) + ${SESSION_FAMILY_PASSKEY_IDS_ROLLOUT_MARGIN}::interval,
    ${SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR.toISOString()}::timestamptz
  )`;
}
