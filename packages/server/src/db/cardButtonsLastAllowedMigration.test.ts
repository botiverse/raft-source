import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { test as unitTest } from "vitest";
import { createApiTest } from "../test/integration/apiTest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";
import { integrationAuditEvents, oauthAppLinkPreviews, oauthClientInstalls } from "./schema";
import { createOAuthClient } from "../services/oauthService";

// The card-button endpoint last allowed on an installation, kept through a
// withdraw (#wg-apps-ux:#36, RFC 076 §17). The migration adds one nullable
// column to oauth_client_installs under a 2 s lock wait, then backfills it: a
// row with an allow in place gets that endpoint; a withdrawn one gets the
// endpoint of its latest allow in the audit, unless that allow is older than
// the row (a reinstall starts clean). The data steps are the migration file's
// own statements, read off disk and run on seeded rows.
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const test = createApiTest();

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migrationSteps(): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith("_card_buttons_last_allowed_endpoint"));
  assert.ok(entry, "the migration is in the journal");
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

unitTest("adds one nullable column under a 2 s lock wait, then two UPDATEs", async () => {
  const steps = await migrationSteps();
  assertBoundedLockTimeout(steps[0], "oauth_client_installs is read by every link card read", { maxMs: 2_000 });
  assert.equal(steps[1], "SET LOCAL statement_timeout = '5s';");
  assert.equal(steps[2], `ALTER TABLE "oauth_client_installs" ADD COLUMN "last_allowed_action_endpoint" text;`);
  assert.equal(steps.length, 5);
  assert.match(steps[3]!, /^UPDATE "oauth_client_installs"\s+SET "last_allowed_action_endpoint" = "allowed_action_endpoint"\s+WHERE "allowed_action_endpoint" IS NOT NULL;$/);
  assert.match(steps[4]!, /^UPDATE "oauth_client_installs" AS i\s+SET "last_allowed_action_endpoint" = latest\.endpoint/);
});

test("backfill: the allow in place; else the latest allow in the audit since the row was created; else nothing", async ({ db, seed }) => {
  const [inPlace, fromAudit] = (await migrationSteps()).slice(3);
  const owner = await seed.human();
  const home = await seed.server({ owner });
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes));
  const { client } = await createOAuthClient({ serverId: home.id, createdByUserId: owner.id, clientId: `last-allowed-${Date.now()}`, name: "last allowed", appType: "third_party_global" });
  const origin = `https://last-allowed-${Date.now()}.example.test`;
  await db.insert(oauthAppLinkPreviews).values({ clientId: client.id, origin, endpoint: `${origin}/callback`, paths: ["/p"], actionEndpoint: `${origin}/v3` });
  const allowedEvent = (serverId: string, createdAt: Date, actionEndpoint?: string) => db.insert(integrationAuditEvents).values({
    serverId, clientId: client.id, eventType: "app.link_card_actions_allowed", eventCategory: "registration", outcome: "success", source: "web",
    actorType: "human", actorId: owner.id, targetType: "app", targetId: client.id, createdAt,
    metadata: { clientKey: client.clientId, ...(actionEndpoint === undefined ? {} : { actionEndpoint }) },
  });
  async function installation(input: { createdAt: Date; allowed?: string; events?: Array<[Date, string | undefined]> }) {
    const server = await seed.server({ owner });
    const [row] = await db.insert(oauthClientInstalls).values({
      clientId: client.id, serverId: server.id, installedByUserId: owner.id, createdAt: input.createdAt,
      ...(input.allowed ? { allowedActionEndpoint: input.allowed, actionsAllowedAt: at(30) } : {}),
    }).returning();
    for (const [when, endpoint] of input.events ?? []) await allowedEvent(server.id, when, endpoint);
    return { id: row!.id, serverId: server.id };
  }
  // In place: that endpoint, whatever the audit says.
  const allowedNow = await installation({ createdAt: at(0), allowed: `${origin}/v2`, events: [[at(1), `${origin}/v1`], [at(2), `${origin}/v2`]] });
  // Withdrawn: the latest allow's endpoint (an event without one does not count).
  const withdrawn = await installation({ createdAt: at(0), events: [[at(1), `${origin}/v1`], [at(2), `${origin}/v2`], [at(3), undefined]] });
  // Reinstalled after its allows: they were the old row's.
  const reinstalled = await installation({ createdAt: at(10), events: [[at(1), `${origin}/v1`]] });
  // Never allowed on its Server (the allows above were on other Servers).
  const never = await installation({ createdAt: at(0) });

  await db.execute(sql.raw(inPlace!));
  await db.execute(sql.raw(fromAudit!));
  const last = async (id: string) => (await db.select({ last: oauthClientInstalls.lastAllowedActionEndpoint }).from(oauthClientInstalls).where(eq(oauthClientInstalls.id, id)))[0]!.last;
  assert.equal(await last(allowedNow.id), `${origin}/v2`, "in place");
  assert.equal(await last(withdrawn.id), `${origin}/v2`, "withdrawn: its latest allow with an endpoint");
  assert.equal(await last(reinstalled.id), null, "allows older than the row are an earlier installation's");
  assert.equal(await last(never.id), null, "never allowed here: other Servers' allows are not this row's");
  const [allowedAfter] = await db.select({ allowed: oauthClientInstalls.allowedActionEndpoint }).from(oauthClientInstalls).where(eq(oauthClientInstalls.id, withdrawn.id));
  assert.equal(allowedAfter!.allowed, null, "the backfill allows nothing");
});
