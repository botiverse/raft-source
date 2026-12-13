import { dbTest as test } from "../test/integration/dbTest";
import { openTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { jointChannels, jointChannelServers, servers, users } from "../db/schema";
import { createChannel } from "./channelService";
import { isChannelReadOnlyByBillingFeature } from "./planService";
import { createServer } from "./serverService";
import {
  FILE_UPLOAD_APPSUMO_QUOTA_EXCEEDED_MESSAGE,
  FileUploadQuotaExceededError,
  buildFileUploadQuotaExceededResponse,
  fileUploadQuotaExceededMessage,
  getFileUploadQuotaSummary,
  type FileUploadQuotaSummary,
  withFileUploadQuota,
} from "./fileUploadQuotaService";


async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return user;
}

test("Free monthly upload quota allows exact 100 MiB boundary and rejects the next byte", async ({ db }) => {

  const owner = await seedUser("quota-free-owner");
  const server = await createServer("Quota Free", `quota-free-${randomUUID()}`, owner.id);
  const now = new Date("2026-06-23T12:00:00Z");

  await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES, async () => "ok", now);
  const summary = await getFileUploadQuotaSummary(server.id, now);
  assert.equal(summary.usedBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES);
  assert.equal(summary.remainingBytes, 0);

  await assert.rejects(
    () => withFileUploadQuota(server.id, 1, async () => "blocked", now),
    FileUploadQuotaExceededError,
  );
});

test("failed upload work does not count against Free quota", async ({ db }) => {

  const owner = await seedUser("quota-fail-owner");
  const server = await createServer("Quota Failed", `quota-failed-${randomUUID()}`, owner.id);
  const now = new Date("2026-06-23T12:00:00Z");

  await assert.rejects(
    () => withFileUploadQuota(server.id, 42, async () => {
      throw new Error("storage failed");
    }, now),
    /storage failed/,
  );

  const summary = await getFileUploadQuotaSummary(server.id, now);
  assert.equal(summary.usedBytes, 0);
  assert.equal(summary.remainingBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES);
});

test("Free upload quota resets by billing month", async ({ db }) => {

  const owner = await seedUser("quota-month-owner");
  const server = await createServer("Quota Month", `quota-month-${randomUUID()}`, owner.id);

  await withFileUploadQuota(server.id, 100, async () => "ok", new Date("2026-06-30T23:59:00Z"));
  const julySummary = await getFileUploadQuotaSummary(server.id, new Date("2026-07-01T00:00:00Z"));
  assert.equal(julySummary.usedBytes, 0);
  assert.equal(julySummary.remainingBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES);
});

test("concurrent Free upload quota claims serialize and only one over-limit claimant counts", async ({ db }) => {

  const owner = await seedUser("quota-concurrent-owner");
  const server = await createServer("Quota Concurrent", `quota-concurrent-${randomUUID()}`, owner.id);
  const now = new Date("2026-06-23T12:00:00Z");
  const requestBytes = 60 * 1024 * 1024;

  const results = await Promise.allSettled([
    withFileUploadQuota(server.id, requestBytes, async () => "first", now),
    withFileUploadQuota(server.id, requestBytes, async () => "second", now),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);

  const summary = await getFileUploadQuotaSummary(server.id, now);
  assert.equal(summary.usedBytes, requestBytes);
  assert.equal(summary.remainingBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES - requestBytes);
});

test("active full-featured trial accounts Free uploads but does not enforce the monthly quota", async ({ db }) => {

  const owner = await seedUser("quota-trial-owner");
  const server = await createServer("Quota Trial", `quota-trial-${randomUUID()}`, owner.id);
  const now = new Date("2026-06-14T12:00:00Z");

  await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1, async () => "ok", now);
  const summary = await getFileUploadQuotaSummary(server.id, now);

  assert.equal(summary.limited, true);
  assert.equal(summary.enforced, false);
  assert.equal(summary.limitBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES);
  assert.equal(summary.remainingBytes, 0);
  assert.equal(summary.usedBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1);
});

test("Free upload accounting from the trial is enforced after the trial ends", async ({ db }) => {

  const owner = await seedUser("quota-trial-carryover-owner");
  const server = await createServer("Quota Trial Carryover", `quota-trial-carryover-${randomUUID()}`, owner.id);

  await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1, async () => "ok", new Date("2026-06-14T12:00:00Z"));
  const postTrialSummary = await getFileUploadQuotaSummary(server.id, new Date("2026-06-23T12:00:00Z"));

  assert.equal(postTrialSummary.limited, true);
  assert.equal(postTrialSummary.enforced, true);
  assert.equal(postTrialSummary.usedBytes, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1);
  assert.equal(postTrialSummary.remainingBytes, 0);
  await assert.rejects(
    () => withFileUploadQuota(server.id, 1, async () => "blocked", new Date("2026-06-23T12:00:00Z")),
    FileUploadQuotaExceededError,
  );
});

const MIB = 1024 * 1024;

function freeSummary(month: string, remainingBytes: number, reservedBytes = 0): FileUploadQuotaSummary {
  const limitBytes = FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES;
  return { month, plan: "free", limited: true, enforced: true, limitBytes, usedBytes: limitBytes - remainingBytes - reservedBytes, reservedBytes, remainingBytes };
}

// #customer-support:#135: a CLI upload of a 24.8 MB file refused with 17.8 MiB
// left, and the agent could only say "quota exceeded".
test("the monthly quota refusal says the file's size, what is left and used, and the reset date", () => {
  const summary = freeSummary("2026-11", Math.round(17.8 * MIB));
  assert.equal(
    fileUploadQuotaExceededMessage(summary, Math.round(24.8 * MIB), "this file"),
    "Monthly file upload quota exceeded: this file is 24.8 MB, but only 17.8 MB of this server's 100 MB monthly quota is left (82.2 MB used). It resets on Dec 1, 2026 at 00:00 UTC. See usage in Settings > Plan & billing. Free includes 100 MB of file uploads per month; Pro has no monthly upload limit, and single files can be up to 200 MB.",
  );
  // Without the request's size: what is left and used, and the reset.
  assert.equal(
    fileUploadQuotaExceededMessage(summary),
    "Monthly file upload quota exceeded: 17.8 MB of this server's 100 MB monthly quota is left (82.2 MB used). It resets on Dec 1, 2026 at 00:00 UTC. See usage in Settings > Plan & billing. Free includes 100 MB of file uploads per month; Pro has no monthly upload limit.",
  );
  // Several files (buffered uploads, Artifact publishes): "this upload".
  assert.match(fileUploadQuotaExceededMessage(summary, 30 * MIB), /: this upload is 30 MB, but only 17\.8 MB /);
});

test("the monthly quota refusal resets on the first of the next UTC month, across the year", () => {
  // December resets in January of the next year; uploads in flight count as used, as Settings shows.
  const message = fileUploadQuotaExceededMessage(freeSummary("2026-12", 512 * 1024, 2 * MIB), 3 * MIB, "this file");
  assert.equal(
    message,
    "Monthly file upload quota exceeded: this file is 3 MB, but only 512.0 KB of this server's 100 MB monthly quota is left (99.5 MB used). It resets on Jan 1, 2027 at 00:00 UTC. See usage in Settings > Plan & billing. Free includes 100 MB of file uploads per month; Pro has no monthly upload limit, and single files can be up to 200 MB.",
  );
  assert.match(fileUploadQuotaExceededMessage(freeSummary("2027-01", 0)), /^Monthly file upload quota exceeded: 0 B of this server's 100 MB monthly quota is left \(100 MB used\)\. It resets on Feb 1, 2027 at 00:00 UTC\. See usage in Settings > Plan & billing\./);
});

test("Free upload quota exceeded response includes Billing URL and a next action for a person or an agent", async () => {
  const previousAppUrl = process.env.APP_URL;
  process.env.APP_URL = "https://app.example.test";
  try {
    await openTestDatabase("pglite://");
    const owner = await seedUser("quota-url-owner");
    const server = await createServer("Quota URL", `quota-url-${randomUUID()}`, owner.id);
    const now = new Date("2026-06-23T12:00:00Z");

    await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES, async () => "ok", now);
    const err = await withFileUploadQuota(server.id, 1, async () => "blocked", now)
      .then(
        () => null,
        (caught) => caught,
      );
    assert.ok(err instanceof FileUploadQuotaExceededError);

    // A person (the web upload route) is told to ask an owner.
    const body = await buildFileUploadQuotaExceededResponse(server.id, err, "human");
    assert.equal(body.errorCode, "FILE_UPLOAD_QUOTA_EXCEEDED");
    assert.equal(body.error, "Monthly file upload quota exceeded: this upload is 1 B, but only 0 B of this server's 100 MB monthly quota is left (100 MB used). It resets on Jul 1, 2026 at 00:00 UTC. See usage in Settings > Plan & billing. Free includes 100 MB of file uploads per month; Pro has no monthly upload limit.");
    assert.equal(body.billingUrl, `https://app.example.test/s/${server.slug}/settings/billing`);
    assert.equal(body.suggestedNextAction, `Ask a server owner to open Settings > Plan & billing and upgrade to Pro: https://app.example.test/s/${server.slug}/settings/billing`);
    // An agent says why in the conversation, and may suggest Pro: Raft never requires payment (cindyz).
    const agentBody = await buildFileUploadQuotaExceededResponse(server.id, err, "agent");
    assert.deepEqual({ ...agentBody, suggestedNextAction: undefined }, { ...body, suggestedNextAction: undefined }, "only the next action differs");
    assert.equal(
      agentBody.suggestedNextAction,
      `Say in the conversation that the file wasn't uploaded and why. If upgrading to Pro would help the person here, you can suggest that a server owner look at Settings > Plan & billing: https://app.example.test/s/${server.slug}/settings/billing`,
    );
  } finally {
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
  }
});

test("AppSumo upload quota exceeded response names the AppSumo plan and Plan & billing, not Pro", async () => {
  const previousAppUrl = process.env.APP_URL;
  process.env.APP_URL = "https://app.example.test";
  try {
    await openTestDatabase("pglite://");
    const owner = await seedUser("quota-appsumo-owner");
    const server = await createServer("Quota AppSumo", `quota-appsumo-${randomUUID()}`, owner.id);
    const now = new Date("2026-06-23T12:00:00Z");
    await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES, async () => "ok", now);
    const summary = await getFileUploadQuotaSummary(server.id, now);
    // The summary an AppSumo server's refusal carries (its lifetime tier's allowance).
    const err = new FileUploadQuotaExceededError({ ...summary, appsumo: { tier: 1, lifetime: true } }, 1);

    for (const reader of ["human", "agent"] as const) {
      const body = await buildFileUploadQuotaExceededResponse(server.id, err, reader);
      assert.equal(body.error, FILE_UPLOAD_APPSUMO_QUOTA_EXCEEDED_MESSAGE, reader);
      assert.equal(
        body.suggestedNextAction,
        `Ask the server owner to review the AppSumo plan and storage usage in Settings > Plan & billing: https://app.example.test/s/${server.slug}/settings/billing`,
        reader,
      );
    }
  } finally {
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
  }
});

test("Pro and internal plan uploads are unrestricted by Free monthly quota", async ({ db }) => {

  const owner = await seedUser("quota-paid-owner");
  const proServer = await createServer("Quota Pro", `quota-pro-${randomUUID()}`, owner.id);
  const founderServer = await createServer("Quota Founder", `quota-founder-${randomUUID()}`, owner.id);
  const partnerServer = await createServer("Quota Partner", `quota-partner-${randomUUID()}`, owner.id);
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, proServer.id));
  await getDb().update(servers).set({ plan: "founder" }).where(eq(servers.id, founderServer.id));
  await getDb().update(servers).set({ plan: "partner" }).where(eq(servers.id, partnerServer.id));

  for (const server of [proServer, founderServer, partnerServer]) {
    await withFileUploadQuota(server.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1, async () => "ok");
    const summary = await getFileUploadQuotaSummary(server.id);
    assert.equal(summary.limited, false);
    assert.equal(summary.enforced, false);
    assert.equal(summary.limitBytes, -1);
    assert.equal(summary.remainingBytes, -1);
    assert.equal(summary.usedBytes, 0);
  }
});

test("Joint Channel Pro access does not lift the Free participant upload quota", async ({ db: database }) => {

  const db = getDb();
  const proOwner = await seedUser("quota-joint-pro-owner");
  const freeOwner = await seedUser("quota-joint-free-owner");
  const proServer = await createServer("Quota Joint Pro", `quota-joint-pro-${randomUUID()}`, proOwner.id);
  const freeServer = await createServer("Quota Joint Free", `quota-joint-free-${randomUUID()}`, freeOwner.id);
  await db.update(servers).set({ plan: "pro" }).where(eq(servers.id, proServer.id));

  const canonical = await createChannel(proServer.id, `quota-joint-canonical-${randomUUID()}`);
  const proProjection = await createChannel(proServer.id, `quota-joint-pro-local-${randomUUID()}`, undefined, "joint");
  const freeProjection = await createChannel(freeServer.id, `quota-joint-free-local-${randomUUID()}`, undefined, "joint");
  const [joint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonical.id,
    createdByServerId: proServer.id,
    createdByUserId: proOwner.id,
  }).returning();
  await db.insert(jointChannelServers).values([
    {
      jointChannelId: joint.id,
      serverId: proServer.id,
      localChannelId: proProjection.id,
      role: "host",
      joinedByUserId: proOwner.id,
    },
    {
      jointChannelId: joint.id,
      serverId: freeServer.id,
      localChannelId: freeProjection.id,
      role: "participant",
      joinedByUserId: freeOwner.id,
    },
  ]);

  const now = new Date("2026-06-23T12:00:00Z");
  assert.equal(await isChannelReadOnlyByBillingFeature(freeProjection.id, freeServer.id, now), false);

  await withFileUploadQuota(freeServer.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES, async () => "free-boundary", now);
  await assert.rejects(
    () => withFileUploadQuota(freeServer.id, 1, async () => "free-over-limit", now),
    FileUploadQuotaExceededError,
  );

  await withFileUploadQuota(proServer.id, FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES + 1, async () => "pro-unrestricted", now);
  const freeSummary = await getFileUploadQuotaSummary(freeServer.id, now);
  const proSummary = await getFileUploadQuotaSummary(proServer.id, now);
  assert.equal(freeSummary.plan, "free");
  assert.equal(freeSummary.limited, true);
  assert.equal(freeSummary.enforced, true);
  assert.equal(freeSummary.remainingBytes, 0);
  assert.equal(proSummary.plan, "pro");
  assert.equal(proSummary.limited, false);
  assert.equal(proSummary.enforced, false);
  assert.equal(proSummary.limitBytes, -1);
});
