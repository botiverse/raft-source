import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";

import { checkEndpoint, parseArgs, run, type RunOptions } from "../../scripts/backfill-computer-revocation-cause";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { accountDeletionRequests, computers, serverMembers, sessionFamilies } from "../db/schema";
import { revokeComputersOfDeletedAccount } from "../services/accountDeletion/requests";
import { generateComputerApiKeyMaterial } from "../services/computerCredentialService";
import { revokeComputerKeyInTransaction } from "../services/computerKeyRevocation";
import { revokeKeysOfRevokedDeviceSessions } from "../services/deviceSessionKeys";
import { registerMachine } from "../services/machineService";
import { removeMember } from "../services/serverService";
import { resetServerSetup } from "../services/serverSetupStateService";
import { revokeWhatRevokedWebSessionsIssued } from "../services/webSessionIssuedKeys";

// The one-time backfill (scripts/backfill-computer-revocation-cause.ts, #603)
// records why each Computer revoked before #603 was revoked, from its
// `computer.key_revoked` audit row, through the same mapping the revoke paths
// use. Here each revoke goes through its real path, its recorded cause is
// wiped as an older release left it, and the backfill must write back exactly
// what the path wrote.

const test = createApiTest();

async function attachComputer(serverId: string, attacherId: string, name: string, registrantId = attacherId) {
  const { machine } = await registerMachine(serverId, registrantId, name);
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, apiKeyHash: material.apiKeyHash, apiKeyPrefix: material.apiKeyPrefix, apiKeyHmac: material.apiKeyHmac,
    attachedByUserId: attacherId, machineId: machine.id,
  }).returning();
  return computer!.id;
}

const causeColumns = { id: computers.id, via: computers.revokedVia, by: computers.revokedByUserId, subject: computers.revokedSubjectUserId, operationId: computers.revokedOperationId };

async function causes(ids: string[]) {
  const rows = await getDb().select(causeColumns).from(computers).where(inArray(computers.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

function options(mode: RunOptions["mode"]) {
  const lines: string[] = [];
  const opts: RunOptions = { mode, batchSize: 2, sleepMs: 0, log: (line) => lines.push(line) };
  return { opts, lines };
}

test("dry-run and count write nothing; apply writes back what each revoke path wrote; unmapped rows stay; a re-run does nothing", async ({ seed }) => {
  const owner = await seed.human();
  const person = await seed.human();
  const colleague = await seed.human();
  const server = await seed.server({ owner, members: [person, colleague] });
  const fresh = await seed.server({ owner });

  const left = await attachComputer(server.id, person.id, "left-laptop");
  const manual = await attachComputer(server.id, colleague.id, "manual-box");
  const device = await attachComputer(server.id, colleague.id, "device-box");
  const registrants = await attachComputer(server.id, owner.id, "colleague-box", colleague.id);
  const reset = await attachComputer(fresh.id, owner.id, "reset-box");
  const noAudit = await attachComputer(server.id, owner.id, "no-audit-box");
  // The owner's Computer on the owner's machine, whose key the colleague's web session adopted.
  const adopted = await attachComputer(server.id, owner.id, "adopted-box");

  await removeMember(server.id, person.id, { reason: "left", actorUserId: person.id, actorRole: "member" });
  await getDb().transaction((tx) => revokeComputerKeyInTransaction(tx, { computerId: manual, by: { via: "web", userId: owner.id, actorRole: "owner" } }));
  const [family] = await getDb().insert(sessionFamilies).values({ userId: colleague.id, scope: "device", revokedAt: new Date(), revokedReason: "device_login_revoked" }).returning();
  await getDb().update(computers).set({ keyIssuedBySessionFamilyId: family!.id }).where(eq(computers.id, device));
  await revokeKeysOfRevokedDeviceSessions({ familyId: family!.id });
  // The colleague asks to delete their account: their request, the revoke of their machine's Computers, and of their web sessions' keys.
  const deletionAt = new Date();
  await getDb().insert(accountDeletionRequests).values({
    userId: colleague.id, source: "self", actorUserId: colleague.id, requestedAt: deletionAt,
    scheduledFor: new Date(deletionAt.getTime() + 14 * 86_400_000), state: "pending",
  });
  await getDb().transaction((tx) => revokeComputersOfDeletedAccount(tx, { userId: colleague.id, actorUserId: colleague.id, now: deletionAt }));
  const [webFamily] = await getDb().insert(sessionFamilies).values({ userId: colleague.id, revokedAt: deletionAt, revokedReason: "revoke_all" }).returning();
  await getDb().update(computers).set({ keyIssuedByWebSessionFamilyId: webFamily!.id }).where(eq(computers.id, adopted));
  await revokeWhatRevokedWebSessionsIssued({ familyId: webFamily!.id }, "account_deletion_requested");
  await getDb().update(serverMembers).set({ setupStatus: "in_progress" }).where(eq(serverMembers.serverId, fresh.id));
  await resetServerSetup({ serverId: fresh.id, actor: { type: "user", id: owner.id } });
  // Revoked with no audit row at all.
  await getDb().update(computers).set({ revokedAt: new Date() }).where(eq(computers.id, noAudit));

  const mapped = [left, manual, device, registrants, reset];
  const all = [...mapped, noAudit, adopted];
  const recorded = await causes([...mapped, adopted]);
  assert.deepEqual({ via: recorded.get(adopted)!.via, subject: recorded.get(adopted)!.subject }, { via: "account_deleted", subject: colleague.id }, "live: whose session it was");
  assert.deepEqual(mapped.map((id) => recorded.get(id)!.via), ["member_left", "key_revoked_manually", "session_revoked", "account_deleted", "setup_reset"]);
  assert.equal(recorded.get(registrants)!.subject, colleague.id, "the registrant deleting their account");
  // As an older release left them: no cause; revoked_by_user_id only where it wrote one (web, membership).
  await getDb().update(computers).set({ revokedVia: null, revokedSubjectUserId: null, revokedOperationId: null }).where(inArray(computers.id, all));
  await getDb().update(computers).set({ revokedByUserId: null }).where(inArray(computers.id, [device, reset, noAudit]));
  const wiped = await getDb().select().from(computers).where(inArray(computers.id, all)).orderBy(computers.id);

  const dry = options("dry-run");
  const planned = await run(dry.opts);
  assert.deepEqual(await getDb().select().from(computers).where(inArray(computers.id, all)).orderBy(computers.id), wiped, "a dry-run writes nothing");
  assert.equal(planned.updated, 0);
  for (const id of mapped) assert.ok(dry.lines.some((line) => line.startsWith("[COMPUTER_REVOCATION_BACKFILL_ROW]") && line.includes(`computer=${id}`)), `a _ROW line for ${id}`);
  assert.ok(dry.lines.some((line) => line === `[COMPUTER_REVOCATION_BACKFILL_UNMAPPED] computer=${noAudit} server=${server.id} reason=no_audit_row`));

  const count = options("count");
  const counted = await run(count.opts);
  assert.ok(!count.lines.some((line) => line.includes("_ROW]")), "count prints totals only");
  assert.ok(counted.mapped >= mapped.length && counted.unmapped >= 1);
  assert.equal(counted.updated, 0);
  assert.deepEqual(await getDb().select().from(computers).where(inArray(computers.id, all)).orderBy(computers.id), wiped, "a count writes nothing");

  const applied = await run(options("apply").opts);
  assert.ok(applied.updated >= mapped.length);
  const backfilled = await causes(all);
  for (const id of mapped) assert.deepEqual(backfilled.get(id), recorded.get(id), `the backfill writes what the revoke path wrote (${recorded.get(id)!.via})`);
  assert.deepEqual({ via: backfilled.get(noAudit)!.via, subject: backfilled.get(noAudit)!.subject }, { via: null, subject: null }, "unmapped: the generic copy");
  // The audit row does not say whose session adopted it, and the machine's registrant (the owner) deleted nothing: no one is named.
  assert.deepEqual({ via: backfilled.get(adopted)!.via, subject: backfilled.get(adopted)!.subject }, { via: "account_deleted", subject: null }, "an adopted Computer is never pinned on its registrant");

  const again = await run(options("apply").opts);
  assert.deepEqual({ mapped: again.mapped, updated: again.updated }, { mapped: 0, updated: 0 }, "idempotent: only the unmapped are left");
});

test("arguments: apply needs an approval and a run id; production reads a replica and writes the primary", () => {
  assert.equal(parseArgs(["--environment", "local"]).mode, "dry-run");
  assert.equal(parseArgs(["--", "--environment", "staging", "--count"]).mode, "count");
  assert.throws(() => parseArgs(["--environment", "production", "--apply"]), /approval-reference/);
  assert.throws(() => parseArgs(["--environment", "production", "--apply", "--approval-reference", "link"]), /run-id/);
  assert.throws(() => parseArgs(["--environment", "production", "--run-id", "x"]), /only for --apply/);
  assert.throws(() => parseArgs(["--apply"]), /environment/);
  assert.match(checkEndpoint("production", "count", false) ?? "", /replica/);
  assert.match(checkEndpoint("production", "apply", true) ?? "", /primary/);
  assert.equal(checkEndpoint("production", "dry-run", true), null);
  assert.equal(checkEndpoint("local", "apply", false), null);
});
