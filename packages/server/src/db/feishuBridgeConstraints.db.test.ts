// The Feishu bridge's schema step (Feishu bridge design v5 7.3, migration
// feishu_bridge_constraints): Feishu rows can be written, Slack
// rows are still refused where they were, and the database itself refuses
// cross-provider installs and a customer self-built app used by another server.
//
// Registration consistency and the owner fence are tested on the real tables.
// The same cases run on the migrated PGlite of the db tests (server shards)
// and, with FEISHU_BRIDGE_CONSTRAINTS_REAL_PG_URL set, on real PostgreSQL 17
// (an empty database; the migrations are applied first). No CI step sets it
// yet: wiring one into test.yml is a person's change. Every write is rolled back.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql, type SQL } from "drizzle-orm";
import pg from "pg";
import { test } from "vitest";
import { closeDatabase, getDb, initDatabase, type Database } from "./index";
import { oauthClients, servers, users } from "./schema";
import { dbTest } from "../test/integration/dbTest";
import { migrateRealPgTestDatabase } from "../test/integration/realPgMigrate";

const REAL_PG_URL = process.env.FEISHU_BRIDGE_CONSTRAINTS_REAL_PG_URL;
const REAL_PG_REQUIRED = process.env.FEISHU_BRIDGE_CONSTRAINTS_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));
const DIGEST = "a".repeat(64);

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

class RolledBack extends Error {}

function pgError(error: unknown): { code?: string; constraint?: string; message?: string } {
  let current: unknown = error;
  while (current && typeof current === "object") {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) return candidate as never;
    current = candidate.cause;
  }
  return {};
}

async function scenario(db: Database): Promise<void> {
  await assert.rejects(db.transaction(async (tx) => {
    await run(tx);
    throw new RolledBack();
  }), RolledBack);
}

async function run(tx: Tx): Promise<void> {
  const ok = async (statement: SQL) => {
    await tx.transaction(async (sp) => { await sp.execute(statement); });
  };
  const refused = async (label: string, statement: SQL, code: string, constraint: string) => {
    let caught: unknown = null;
    try {
      await tx.transaction(async (sp) => { await sp.execute(statement); });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, `${label}: the database accepted it`);
    const { code: actual, constraint: actualConstraint, message } = pgError(caught);
    assert.deepEqual({ code: actual, constraint: actualConstraint }, { code, constraint }, `${label}: ${message ?? String(caught)}`);
  };
  const one = async <T>(statement: SQL) => (await tx.execute(statement)).rows[0] as T;

  // Two servers, A owns the Feishu app.
  const suffix = randomUUID().slice(0, 8);
  const [owner] = await tx.insert(users).values({ email: `feishu-schema-${suffix}@raft.test`, name: "feishu-schema", passwordHash: "x", emailVerified: true }).returning();
  const [serverA] = await tx.insert(servers).values({ name: "feishu-a", slug: `feishu-a-${suffix}`, ownerId: owner!.id }).returning();
  const [serverB] = await tx.insert(servers).values({ name: "feishu-b", slug: `feishu-b-${suffix}`, ownerId: owner!.id }).returning();
  const client = async (name: string) => (await tx.insert(oauthClients).values({
    serverId: serverA!.id, clientId: `feishu-schema-${name}-${suffix}`, clientSecretHash: "x", appType: "slock_builtin",
    name, allowedScopes: [], createdByUserId: owner!.id,
  }).returning())[0]!.id;
  const slackClient = await client("slack");
  const feishuClient = await client("feishu");
  const spareClient = await client("spare");
  const a = serverA!.id;
  const b = serverB!.id;
  const human = owner!.id;

  // ── external_app_registrations ──
  const registration = (input: { client: string; provider: string; appId: string; extra?: SQL }) => sql`
    INSERT INTO external_app_registrations (id, oauth_client_id, provider, environment, provider_app_id, provider_oauth_client_id,
      capability_manifest_version, capability_manifest_hash${input.extra ? sql`, distribution, owner_server_id` : sql``})
    VALUES (gen_random_uuid(), ${input.client}, ${input.provider}, 'test', ${input.appId}, ${input.appId}, 1, 'v1'${input.extra ? sql`, ${input.extra}` : sql``})
    RETURNING id`;
  // A writer from before the columns: platform, no owner.
  const slackReg = (await one<{ id: string }>(registration({ client: slackClient, provider: "slack", appId: `A${suffix}` }))).id;
  const feishuReg = (await one<{ id: string }>(registration({ client: feishuClient, provider: "feishu", appId: `cli_${suffix}`, extra: sql`'customer_self_built', ${a}` }))).id;
  assert.deepEqual(await one(sql`SELECT distribution, owner_server_id FROM external_app_registrations WHERE id = ${slackReg}`), { distribution: "platform", owner_server_id: null });

  await refused("a Slack registration that is not the platform app", registration({ client: spareClient, provider: "slack", appId: `A2${suffix}`, extra: sql`'customer_self_built', ${a}` }), "23514", "external_app_registration_slack_platform");
  await refused("a self-built registration without an owner", registration({ client: spareClient, provider: "feishu", appId: `cli2_${suffix}`, extra: sql`'customer_self_built', NULL` }), "23514", "external_app_registration_owner_valid");
  await refused("a platform registration with an owner", registration({ client: spareClient, provider: "feishu", appId: `cli2_${suffix}`, extra: sql`'platform', ${a}` }), "23514", "external_app_registration_owner_valid");
  await refused("an unknown distribution", registration({ client: spareClient, provider: "feishu", appId: `cli2_${suffix}`, extra: sql`'store', NULL` }), "23514", "external_app_registration_distribution_valid");
  await refused("an unknown provider", registration({ client: spareClient, provider: "lark", appId: `cli2_${suffix}` }), "23514", "external_app_registration_provider_valid");

  // ── external_app_registration_secrets ──
  const secret = (purpose: string) => sql`
    INSERT INTO external_app_registration_secrets (id, registration_id, purpose, encrypted_secret_ref, envelope_key_id)
    VALUES (gen_random_uuid(), ${feishuReg}, ${purpose}, 'sealed', 'env:FEISHU_BRIDGE_SECRET_KEYS:k1')`;
  for (const purpose of ["feishu_app_secret", "feishu_encrypt_key", "feishu_verification_token"]) await ok(secret(purpose));
  await refused("an unknown secret purpose", secret("feishu_tenant_token"), "23514", "external_app_registration_secret_purpose_valid");

  // ── external_app_server_grants (owner fence) ──
  const grant = (server: string, reg: string) => sql`
    INSERT INTO external_app_server_grants (id, server_id, registration_id, granted_manifest_version, granted_manifest_hash, granted_by_type, granted_by_id)
    VALUES (gen_random_uuid(), ${server}, ${reg}, 1, 'v1', 'human', ${human}) RETURNING id`;
  const feishuGrantA = (await one<{ id: string }>(grant(a, feishuReg))).id;
  const slackGrantA = (await one<{ id: string }>(grant(a, slackReg))).id;
  const slackGrantB = (await one<{ id: string }>(grant(b, slackReg))).id;
  await refused("another server's grant on a self-built registration", grant(b, feishuReg), "23514", "external_app_customer_owner_fence");
  await refused("moving a self-built grant to another server", sql`UPDATE external_app_server_grants SET server_id = ${b} WHERE id = ${feishuGrantA}`, "23514", "external_app_customer_owner_fence");

  // ── external_app_installs ──
  const install = (input: { server: string; reg: string; grant: string; provider?: string; authority: string; team: string | null; authorityId: string }) => sql`
    INSERT INTO external_app_installs (id, server_id, registration_id, server_grant_id, grant_epoch, provider_app_id,
      authority_type, provider_team_id, provider_authority_id${input.provider ? sql`, provider` : sql``})
    VALUES (gen_random_uuid(), ${input.server}, ${input.reg}, ${input.grant}, 1, 'app', ${input.authority}, ${input.team}, ${input.authorityId}${input.provider ? sql`, ${input.provider}` : sql``})
    RETURNING id, provider`;
  // A writer from before the column: no provider, a Slack team install.
  const slackInstall = await one<{ id: string; provider: string }>(install({ server: a, reg: slackReg, grant: slackGrantA, authority: "team", team: `T${suffix}`, authorityId: `T${suffix}` }));
  assert.equal(slackInstall.provider, "slack");
  const feishuInstall = await one<{ id: string; provider: string }>(install({ server: a, reg: feishuReg, grant: feishuGrantA, provider: "feishu", authority: "tenant", team: null, authorityId: `tenant_${suffix}` }));

  // A Feishu registration with a Slack-shaped install.
  await refused("a Feishu registration, install without provider", install({ server: a, reg: feishuReg, grant: feishuGrantA, authority: "team", team: `T2${suffix}`, authorityId: `T2${suffix}` }), "23503", "external_app_installs_registration_provider_fk");
  await refused("a Feishu install shaped as a Slack team", install({ server: a, reg: feishuReg, grant: feishuGrantA, provider: "feishu", authority: "team", team: `T2${suffix}`, authorityId: `T2${suffix}` }), "23514", "external_app_install_provider_authority_valid");
  // A Slack registration with a tenant-shaped install.
  await refused("a Slack install shaped as a tenant", install({ server: a, reg: slackReg, grant: slackGrantA, authority: "tenant", team: null, authorityId: `tenant2_${suffix}` }), "23514", "external_app_install_provider_authority_valid");
  await refused("a Slack registration, Feishu tenant install", install({ server: a, reg: slackReg, grant: slackGrantA, provider: "feishu", authority: "tenant", team: null, authorityId: `tenant2_${suffix}` }), "23503", "external_app_installs_registration_provider_fk");
  // Slack rows refused as before (m0: team only, authority = team).
  await refused("a Slack enterprise install", install({ server: a, reg: slackReg, grant: slackGrantA, authority: "enterprise", team: `T3${suffix}`, authorityId: `T3${suffix}` }), "23514", "external_app_install_provider_authority_valid");
  await refused("a Slack install whose authority is not its team", install({ server: a, reg: slackReg, grant: slackGrantA, authority: "team", team: `T3${suffix}`, authorityId: `E3${suffix}` }), "23514", "external_app_install_provider_authority_valid");
  await refused("an unknown authority type", install({ server: a, reg: feishuReg, grant: feishuGrantA, provider: "feishu", authority: "org", team: null, authorityId: `tenant3_${suffix}` }), "23514", "external_app_install_authority_type_valid");
  // Another server installing the self-built app.
  await refused("another server's install of a self-built registration", install({ server: b, reg: feishuReg, grant: feishuGrantA, provider: "feishu", authority: "tenant", team: null, authorityId: `tenant4_${suffix}` }), "23514", "external_app_customer_owner_fence");
  await refused("moving a self-built install to another server", sql`UPDATE external_app_installs SET server_id = ${b} WHERE id = ${feishuInstall.id}`, "23514", "external_app_customer_owner_fence");
  // The platform app is shared: server B's grant and install on it are fine.
  await ok(install({ server: b, reg: slackReg, grant: slackGrantB, authority: "team", team: `T5${suffix}`, authorityId: `T5${suffix}` }));

  // An install's grant is a grant of its own registration, first write and later move alike.
  await refused("an install naming another registration's grant", install({ server: a, reg: slackReg, grant: feishuGrantA, authority: "team", team: `T6${suffix}`, authorityId: `T6${suffix}` }), "23503", "external_app_installs_server_grant_registration_fk");
  await refused("moving an install to another registration's grant", sql`UPDATE external_app_installs SET server_grant_id = ${feishuGrantA} WHERE id = ${slackInstall.id}`, "23503", "external_app_installs_server_grant_registration_fk");

  // ── external_app_install_server_grants (registration consistency, owner fence) ──
  const association = (server: string, installId: string, reg: string, grantId: string) => sql`
    INSERT INTO external_app_install_server_grants (id, install_id, server_id, registration_id, server_grant_id, grant_epoch, authorized_by_type, authorized_by_id)
    VALUES (gen_random_uuid(), ${installId}, ${server}, ${reg}, ${grantId}, 1, 'human', ${human}) RETURNING id`;
  await ok(association(a, feishuInstall.id, feishuReg, feishuGrantA));
  await refused("another server's association with a self-built install", association(b, feishuInstall.id, feishuReg, feishuGrantA), "23514", "external_app_customer_owner_fence");
  // The platform app's one install serves several servers.
  await ok(association(a, slackInstall.id, slackReg, slackGrantA));
  const slackAssociationB = (await one<{ id: string }>(association(b, slackInstall.id, slackReg, slackGrantB))).id;
  // Its install and grant belong to the registration it names, first write and later move alike.
  await refused("an association naming another registration's install", association(b, feishuInstall.id, slackReg, slackGrantB), "23503", "external_app_install_server_grants_install_registration_fk");
  await refused("an association naming another registration's grant (install matches)", sql`
    INSERT INTO external_app_install_server_grants (id, install_id, server_id, registration_id, server_grant_id, grant_epoch, authorized_by_type, authorized_by_id)
    VALUES (gen_random_uuid(), ${feishuInstall.id}, ${b}, ${feishuReg}, ${slackGrantB}, 1, 'human', ${human})`, "23503", "external_app_install_server_grants_grant_registration_fk");
  await refused("moving an association to another registration's install", sql`UPDATE external_app_install_server_grants SET install_id = ${feishuInstall.id} WHERE id = ${slackAssociationB}`, "23503", "external_app_install_server_grants_install_registration_fk");
  await refused("moving an association to another registration's grant", sql`UPDATE external_app_install_server_grants SET server_grant_id = ${feishuGrantA} WHERE id = ${slackAssociationB}`, "23503", "external_app_install_server_grants_grant_registration_fk");
  await refused("moving another server's association wholly onto the self-built app", sql`
    UPDATE external_app_install_server_grants SET registration_id = ${feishuReg}, install_id = ${feishuInstall.id}, server_grant_id = ${feishuGrantA}
     WHERE id = ${slackAssociationB}`, "23514", "external_app_customer_owner_fence");

  // ── the owner is fixed ──
  await refused("moving a self-built registration to another server", sql`UPDATE external_app_registrations SET owner_server_id = ${b} WHERE id = ${feishuReg}`, "23514", "external_app_registration_owner_immutable");
  await refused("turning a self-built registration into a platform one", sql`UPDATE external_app_registrations SET distribution = 'platform', owner_server_id = NULL WHERE id = ${feishuReg}`, "23514", "external_app_registration_owner_immutable");
  await refused("giving the platform app an owner", sql`UPDATE external_app_registrations SET distribution = 'customer_self_built', owner_server_id = ${a} WHERE id = ${slackReg}`, "23514", "external_app_registration_owner_immutable");
  await ok(sql`UPDATE external_app_registrations SET state = 'disabled', updated_at = now() WHERE id = ${feishuReg}`);
  await ok(sql`UPDATE external_app_registrations SET state = 'active' WHERE id = ${feishuReg}`);

  // ── external_app_ingress_endpoints.url_verified_at, external_ingress_discard_receipts ──
  const endpoint = await one<{ id: string; url_verified_at: Date | null }>(sql`
    INSERT INTO external_app_ingress_endpoints (id, registration_id, environment, exact_request_url, signing_secret_revision, url_verified_at)
    VALUES (gen_random_uuid(), ${feishuReg}, 'test', ${`https://raft.test/api/im-bridges/feishu/events/${suffix}`}, 1, now())
    RETURNING id, url_verified_at`);
  assert.ok(endpoint.url_verified_at);
  const discard = (provider: string, reason: string) => sql`
    INSERT INTO external_ingress_discard_receipts (id, provider, environment, app_registration_id, endpoint_id, endpoint_revision,
      signing_secret_revision, provider_authority_id, provider_event_id, outcome_reason, payload_digest)
    VALUES (gen_random_uuid(), ${provider}, 'test', ${feishuReg}, ${endpoint.id}, 1, 1, ${`tenant_${suffix}`}, ${`ev_${randomUUID()}`}, ${reason}, ${DIGEST})`;
  await ok(discard("feishu", "conversation_unpaired"));
  await ok(discard("feishu", "unsupported_event"));
  await ok(discard("slack", "unsupported_event"));
  await refused("a Slack receipt with the Feishu-only reason", discard("slack", "conversation_unpaired"), "23514", "external_ingress_discard_coordinates_valid");
  await refused("an unknown provider's discard receipt", discard("lark", "conversation_unpaired"), "23514", "external_ingress_discard_coordinates_valid");
  await refused("an unknown discard reason", discard("feishu", "conversation_paired"), "23514", "external_ingress_discard_coordinates_valid");

  // The rest are CHECK-only changes on tables whose rows need a channel and a
  // message: a temporary copy with the live table's CHECKs (and no keys) holds them.
  for (const table of ["external_channel_bindings", "external_inbound_events", "external_outbound_deliveries"]) {
    await tx.execute(sql.raw(`CREATE TEMP TABLE "probe_${table}" (LIKE "${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS) ON COMMIT DROP`));
  }

  // ── external_channel_bindings ──
  const binding = (kind: string, privacy: string) => sql`
    INSERT INTO probe_external_channel_bindings (id, server_id, registration_id, install_id, channel_id, provider_conversation_id,
      provider_conversation_kind, privacy_class, grant_epoch, connection_epoch, consented_by_type, consented_by_id, consented_at)
    VALUES (gen_random_uuid(), ${a}, ${feishuReg}, ${feishuInstall.id}, gen_random_uuid(), 'oc_1', ${kind}, ${privacy}, 1, 1, 'human', ${human}, now())`;
  await ok(binding("feishu_group", "public"));
  await ok(binding("feishu_group", "private"));
  await ok(binding("public_channel", "public"));
  await ok(binding("private_channel", "private"));
  await refused("a public Slack channel bound as private", binding("public_channel", "private"), "23514", "external_channel_binding_privacy_valid");
  await refused("a private Slack channel bound as public", binding("private_channel", "public"), "23514", "external_channel_binding_privacy_valid");
  await refused("an unknown conversation kind", binding("feishu_p2p", "private"), "23514", "external_channel_binding_conversation_kind_valid");

  // ── external_inbound_events ──
  const inbound = (provider: string, version: number) => sql`
    INSERT INTO probe_external_inbound_events (id, provider, environment, app_registration_id, install_id, workspace_id, provider_authority_id,
      provider_conversation_id, provider_event_id, binding_id, binding_epoch, connection_epoch, runtime_revision, raft_channel_id,
      privacy_class, normalized_payload_digest, encrypted_payload, envelope_key_id, payload_expires_at, payload_schema_version)
    VALUES (gen_random_uuid(), ${provider}, 'test', ${feishuReg}, ${feishuInstall.id}, ${`tenant_${suffix}`}, ${`tenant_${suffix}`},
      'oc_1', ${`om_${randomUUID()}`}, ${randomUUID()}, 1, 1, 'runtime-v1', gen_random_uuid(),
      'private', ${DIGEST}, 'sealed', 'env:FEISHU_BRIDGE_PAYLOAD_KEYS:k1', now() + interval '1 day', ${version})`;
  await ok(inbound("feishu", 5));
  await ok(inbound("slack", 4));
  await ok(inbound("slack", 1));
  await refused("a Slack event with the Feishu payload schema", inbound("slack", 5), "23514", "external_inbound_event_coordinates_valid");
  await refused("a Feishu event with a Slack payload schema", inbound("feishu", 4), "23514", "external_inbound_event_coordinates_valid");
  await refused("an unknown payload schema", inbound("feishu", 6), "23514", "external_inbound_event_coordinates_valid");

  // ── external_outbound_deliveries ──
  const outbound = (contract: string, snapshot: string) => sql`
    INSERT INTO probe_external_outbound_deliveries (id, source_message_id, binding_id, binding_epoch, partition_position, delivery_contract_version,
      enqueue_runtime_revision, render_snapshot_schema, render_snapshot, render_snapshot_digest, reconciliation_marker)
    VALUES (gen_random_uuid(), gen_random_uuid(), ${randomUUID()}, 1, 1, ${contract}, 'runtime-v1', ${snapshot}, '{}'::jsonb, ${DIGEST}, ${randomBytes(32).toString("base64url")})`;
  await ok(outbound("feishu-bridge-delivery.v1", "feishu-bridge-render-snapshot.v1"));
  await ok(outbound("slack-bridge-delivery.v1", "slack-bridge-render-snapshot.v5"));
  await refused("a Slack delivery with a Feishu snapshot", outbound("slack-bridge-delivery.v1", "feishu-bridge-render-snapshot.v1"), "23514", "external_outbound_delivery_contract_valid");
  await refused("a Feishu delivery with a Slack snapshot", outbound("feishu-bridge-delivery.v1", "slack-bridge-render-snapshot.v5"), "23514", "external_outbound_delivery_contract_valid");
  await refused("an unknown Slack snapshot", outbound("slack-bridge-delivery.v1", "slack-bridge-render-snapshot.v99"), "23514", "external_outbound_delivery_contract_valid");

  // Every constraint this step adds or replaces is validated.
  const touched = [
    "external_app_registration_provider_valid", "external_app_registration_distribution_valid", "external_app_registration_owner_valid",
    "external_app_registration_slack_platform", "external_app_registrations_id_provider_unique", "external_app_registrations_owner_server_id_servers_id_fk",
    "external_app_registration_secret_purpose_valid", "external_app_install_authority_type_valid", "external_app_install_provider_authority_valid",
    "external_app_installs_registration_provider_fk", "external_app_installs_server_grant_registration_fk", "external_app_installs_id_registration_unique",
    "external_app_server_grants_id_registration_unique", "external_app_install_server_grants_install_registration_fk",
    "external_app_install_server_grants_grant_registration_fk", "external_channel_binding_conversation_kind_valid", "external_channel_binding_privacy_valid",
    "external_ingress_discard_coordinates_valid", "external_inbound_event_coordinates_valid", "external_outbound_delivery_contract_valid",
  ];
  const live = await tx.execute(sql`
    SELECT c.conname, c.convalidated FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname NOT LIKE 'probe_%' AND c.conname IN (${sql.join(touched.map((name) => sql`${name}`), sql`, `)})
     ORDER BY c.conname`);
  assert.deepEqual(live.rows, [...touched].sort().map((conname) => ({ conname, convalidated: true })));
  assert.deepEqual((await tx.execute(sql`SELECT 1 FROM pg_constraint WHERE conname = 'external_app_install_m0_team_only'`)).rows, []);
}

dbTest("Feishu rows can be written, Slack rows are refused as before, cross-provider and cross-server rows are refused (PGlite)", async ({ db }) => {
  await scenario(db);
});

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)("the same on real PostgreSQL", async () => {
  assert.ok(REAL_PG_URL, "FEISHU_BRIDGE_CONSTRAINTS_REAL_PG_REQUIRED=1 but FEISHU_BRIDGE_CONSTRAINTS_REAL_PG_URL is unset");
  const pool = new pg.Pool({ connectionString: REAL_PG_URL, max: 2 });
  try {
    await migrateRealPgTestDatabase(pool, MIGRATIONS_FOLDER);
    await initDatabase(REAL_PG_URL);
    try {
      await scenario(getDb());
    } finally {
      await closeDatabase();
    }
  } finally {
    await pool.end();
  }
}, 120_000);
