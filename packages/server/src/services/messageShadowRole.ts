import { sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { messageShadowFallback, messageShadowHeldOff } from "../metrics";

const fallbackReasons = ["role", "kms_refused", "kms_retryable", "mismatch", "stale", "owner", "key_store", "transaction"] as const;
export type FallbackReason = (typeof fallbackReasons)[number];

// Embed this in the INSERT as well: a pool can acquire a connection long
// after startup. A privileged session cannot pass by assuming the data role.
export const messageShadowRole = sql`EXISTS (
  SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = 'slock_server_rw'
  AND current_user = r.rolname AND session_user = r.rolname
  AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_shdepend WHERE refclassid = 'pg_authid'::regclass
                  AND refobjid = r.oid AND deptype = 'o')
  AND has_schema_privilege(r.oid, 'message_keys', 'USAGE')
  AND NOT has_schema_privilege(r.oid, 'message_keys', 'CREATE')
  AND has_table_privilege(r.oid, 'message_keys.message_owner_keys', 'SELECT')
)`;

let configuredOwners: ReadonlySet<string> = new Set();
export function configuredMessageShadowOwners() { return configuredOwners; }

let pilot: { held: boolean; owners: ReadonlySet<string>; arn: string } | undefined;
export function shadowPilot() { return pilot; }

export function holdShadowForRole() {
  if (pilot) pilot.held = true;
  messageShadowHeldOff.set({ reason: "database_role" }, 1);
  console.warn("[Message encryption] Shadow writes held off: database role check failed");
}

export async function initializeMessageShadowWrites(env = process.env) {
  pilot = undefined;
  configuredOwners = new Set();
  messageShadowHeldOff.reset();
  if (env.RAFT_MESSAGE_WRITE_MODE !== "shadow" ||
      (env.RAFT_RELEASE_BRANCH ?? env.SLOCK_RELEASE_BRANCH) !== "staging") return;
  const owners = (env.RAFT_MESSAGE_SHADOW_OWNER_IDS ?? "").split(",");
  const arn = env.RAFT_MESSAGE_SHADOW_KEY_ARN ?? "";
  if (!owners.every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
      || !/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-f0-9-]{36}$/.test(arn)) {
    throw new Error("Invalid staging message shadow configuration");
  }
  configuredOwners = new Set(owners);
  const schema = await getDb().execute<{ ready: boolean }>(sql`
    SELECT to_regclass('message_keys.message_owner_keys') IS NOT NULL AND
      (SELECT count(*) = 3 FROM pg_catalog.pg_attribute
       WHERE attrelid = to_regclass('public.messages') AND NOT attisdropped
         AND attname IN ('body_revision','body_ciphertext','key_owner_server_id')) AS ready
  `).catch(() => undefined);
  if (!schema?.rows[0]?.ready) {
    messageShadowHeldOff.set({ reason: "schema" }, 1);
    console.warn("[Message encryption] Shadow writes held off: schema unavailable");
    return;
  }
  messageShadowHeldOff.set({ reason: "schema" }, 0);
  pilot = { owners: new Set(owners), arn, held: false };
  try {
    const result = await getDb().execute<{ ok: boolean }>(sql`SELECT ${messageShadowRole} AS ok`);
    if (!result.rows[0]?.ok) return holdShadowForRole();
  } catch {
    return holdShadowForRole();
  }
  for (const reason of fallbackReasons) messageShadowFallback.inc({ reason }, 0);
  messageShadowHeldOff.set({ reason: "database_role" }, 0);
}
