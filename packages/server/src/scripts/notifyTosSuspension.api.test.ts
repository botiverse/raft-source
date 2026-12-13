import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { checkEndpoint, idempotencyKeyFor, parseArgs, run, type RunOptions } from "../../scripts/notify-tos-suspension";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { accountSuspensionEmails, users } from "../db/schema";
import { __setEmailDeliveryObserverForTests, __setResendEmailsForTests, type ObservedEmailDelivery } from "../services/emailService";

// The ops entry (scripts/notify-tos-suspension.ts, #triage:#814): only a
// Terms of Service suspension is mailed, once; a dry-run writes and sends nothing.

const test = createApiTest();

function captureEmails() {
  const deliveries: ObservedEmailDelivery[] = [];
  __setEmailDeliveryObserverForTests((delivery) => deliveries.push(delivery));
  return { deliveries, stop: () => __setEmailDeliveryObserverForTests(null) };
}

function options(overrides: Partial<RunOptions> & Pick<RunOptions, "userIds">) {
  const lines: string[] = [];
  const opts: RunOptions = { apply: true, runId: "run-1", approvalReference: "https://raft.build/m/approval", log: (line) => lines.push(line), ...overrides };
  return { opts, lines };
}

async function retire(userId: string, retiredReason: string | null) {
  await getDb().update(users).set({ retiredAt: new Date(), retiredReason }).where(eq(users.id, userId));
}

const records = (userId: string) => getDb().select().from(accountSuspensionEmails).where(eq(accountSuspensionEmails.userId, userId));

test("a suspension is mailed once: the email states the reason with no link to act on, and a rerun skips it", async ({ seed }) => {
  const human = await seed.human();
  await retire(human.id, "ops_suspended_tos:2026-12-09");
  const emails = captureEmails();
  try {
    const first = options({ userIds: [human.id] });
    assert.deepEqual(await run(first.opts), [{ userId: human.id, outcome: "sent", emailId: null }]);
    assert.equal(emails.deliveries.length, 1);
    const [mail] = emails.deliveries;
    assert.equal(mail!.to, human.email);
    assert.equal(mail!.subject, "Your Raft account has been suspended");
    assert.equal(mail!.idempotencyKey, idempotencyKeyFor(human.id));
    assert.match(mail!.text!, /has been suspended for violating our Terms of Service\./);
    assert.match(mail!.text!, /This decision was confirmed by a manual review\./);
    assert.match(mail!.text!, /To request an export of your data, email contact@raft\.build\./);
    assert.equal(mail!.replyTo, "contact@raft.build");
    assert.ok(!mail!.text!.includes(human.displayName ?? human.name), "no name: the holder's own text could carry a link");
    assert.doesNotMatch(mail!.text!, /https?:\/\//, "no link: no appeal route, no undo");
    assert.doesNotMatch(mail!.text!, /appeal|undo|cancel/i);
    assert.doesNotMatch(mail!.html.replace(/<head>[\s\S]*<\/head>/, ""), /<a\s/i, "no link in the HTML either");

    const [record] = await records(human.id);
    assert.ok(record?.sentAt);
    assert.equal(record.retiredReason, "ops_suspended_tos:2026-12-09");
    assert.equal(record.runId, "run-1");

    const again = options({ userIds: [human.id], runId: "run-2" });
    assert.deepEqual(await run(again.opts), [{ userId: human.id, outcome: "already_sent", sentAt: record.sentAt.toISOString() }]);
    assert.equal(emails.deliveries.length, 1, "a rerun sends nothing");
    assert.equal((await records(human.id))[0]?.runId, "run-1");
  } finally {
    emails.stop();
  }
});

test("any account that isn't a ToS suspension is refused, and one refused id stops the whole --apply", async ({ seed }) => {
  const suspended = await seed.human();
  await retire(suspended.id, "ops_suspended_tos");
  const live = await seed.human();
  const deleted = await seed.human();
  await retire(deleted.id, "account_deleted");
  const otherReasons = await seed.human();
  await retire(otherReasons.id, "OPS_SUSPENDED_TOS");
  const missing = randomUUID();
  const emails = captureEmails();
  try {
    const { opts, lines } = options({ userIds: [suspended.id, live.id, deleted.id, otherReasons.id, missing] });
    assert.deepEqual(await run(opts), [
      { userId: live.id, outcome: "refused", reason: "not_suspended_tos" },
      { userId: deleted.id, outcome: "refused", reason: "not_suspended_tos" },
      { userId: otherReasons.id, outcome: "refused", reason: "not_suspended_tos" },
      { userId: missing, outcome: "refused", reason: "not_found" },
    ]);
    assert.equal(lines.at(-1), "[OPS_TOS_SUSPENSION_EMAIL_REFUSED] an id above is refused: nothing sent");
    assert.equal(emails.deliveries.length, 0);
    assert.deepEqual(await records(suspended.id), [], "the suspended one isn't claimed either");
  } finally {
    emails.stop();
  }
});

test("the dry run says who would be mailed, and writes and sends nothing", async ({ seed }) => {
  const suspended = await seed.human();
  await retire(suspended.id, "ops_suspended_tos");
  const live = await seed.human();
  const emails = captureEmails();
  try {
    const { opts, lines } = options({ userIds: [suspended.id, live.id], apply: false, runId: null, approvalReference: null });
    assert.deepEqual(await run(opts), [
      { userId: suspended.id, outcome: "would_send" },
      { userId: live.id, outcome: "refused", reason: "not_suspended_tos" },
    ]);
    assert.equal(emails.deliveries.length, 0);
    assert.deepEqual(await records(suspended.id), []);
    assert.ok(lines.includes(`[OPS_TOS_SUSPENSION_EMAIL_PERSON] user=${suspended.id} outcome=would_send email=${suspended.email[0]}***@test.invalid`), lines.join("\n"));
    assert.ok(!lines.join("\n").includes(suspended.email), "the email is masked");
  } finally {
    emails.stop();
  }
});

/** The real send path, with Resend's client answering `answer` (what the SDK returns for each kind of failure). */
function resendAnswers(answer: () => { data: { id: string } | null; error: { name: string; statusCode: number | null; message: string } | null }) {
  let calls = 0;
  __setResendEmailsForTests({
    send: (async () => { calls += 1; return answer(); }) as never,
    cancel: (async () => ({ data: null, error: null })) as never,
    get: (async () => ({ data: null, error: null })) as never,
  });
  return { calls: () => calls, stop: () => __setResendEmailsForTests(null) };
}

test("the provider's id is recorded, and the account itself is left exactly as it was", async ({ seed }) => {
  const human = await seed.human();
  await retire(human.id, "ops_suspended_tos");
  const [before] = await getDb().select().from(users).where(eq(users.id, human.id));
  const resend = resendAnswers(() => ({ data: { id: "re_123" }, error: null }));
  try {
    assert.deepEqual(await run(options({ userIds: [human.id] }).opts), [{ userId: human.id, outcome: "sent", emailId: "re_123" }]);
  } finally {
    resend.stop();
  }
  assert.equal((await records(human.id))[0]?.providerEmailId, "re_123");
  assert.deepEqual((await getDb().select().from(users).where(eq(users.id, human.id)))[0], before);
});

test("a 4xx refusal removes its claim; no answer, a 409 or a 5xx keeps it, and the rerun refuses it without sending", async ({ seed }) => {
  const refusedByProvider = await seed.human();
  await retire(refusedByProvider.id, "ops_suspended_tos");
  const refusal = resendAnswers(() => ({ data: null, error: { name: "validation_error", statusCode: 422, message: "bad address" } }));
  try {
    assert.deepEqual(await run(options({ userIds: [refusedByProvider.id] }).opts), [{ userId: refusedByProvider.id, outcome: "failed", error: "Failed to send email" }]);
  } finally {
    refusal.stop();
  }
  assert.deepEqual(await records(refusedByProvider.id), [], "nothing went out: it can be sent again");

  // What Resend's SDK returns for a reset or timeout (no status), a 409 (the same
  // idempotency key already in flight) and a 5xx: any of them may have sent it.
  for (const error of [
    { name: "application_error", statusCode: null, message: "fetch failed" },
    { name: "concurrent_idempotent_requests", statusCode: 409, message: "same idempotency key in progress" },
    { name: "internal_server_error", statusCode: 500, message: "oops" },
  ]) {
    const lost = await seed.human();
    await retire(lost.id, "ops_suspended_tos");
    const failing = resendAnswers(() => ({ data: null, error }));
    try {
      const { opts, lines } = options({ userIds: [lost.id] });
      assert.deepEqual(await run(opts), [{ userId: lost.id, outcome: "failed", error: "Failed to send email" }]);
      assert.match(lines.at(-1)!, /claim=kept/);
    } finally {
      failing.stop();
    }
    const [claimed] = await records(lost.id);
    assert.ok(claimed && claimed.sentAt === null, error.name);
    const rerun = resendAnswers(() => ({ data: { id: "re_again" }, error: null }));
    try {
      assert.deepEqual(await run(options({ userIds: [lost.id] }).opts), [{ userId: lost.id, outcome: "refused", reason: "unconfirmed" }]);
      assert.equal(rerun.calls(), 0, "an unconfirmed send is never repeated by the script");
    } finally {
      rerun.stop();
    }
  }
});

test("arguments: dry-run by default, --apply needs its approval and run id; production endpoints", () => {
  const id = randomUUID();
  assert.deepEqual(parseArgs(["--environment", "production", "--user-id", id]), { environment: "production", userIds: [id], apply: false, approvalReference: null, runId: null });
  assert.throws(() => parseArgs(["--environment", "production", "--user-id", id, "--apply"]), /--approval-reference/);
  assert.throws(() => parseArgs(["--environment", "production", "--user-id", id, "--apply", "--approval-reference", "x"]), /--run-id/);
  assert.throws(() => parseArgs(["--environment", "production", "--user-id", "nope"]), /not a user id/);
  assert.throws(() => parseArgs(["--environment", "production", "--user-id", id, "--user-id", id]), /twice/);
  assert.throws(() => parseArgs(["--environment", "production", "--user-id", id, "--run-id", "r"]), /only for --apply/);
  assert.equal(checkEndpoint("production", false, false, false), "a production dry-run reads a replica: DATABASE_URL is a primary");
  assert.equal(checkEndpoint("production", true, true, true), "--apply writes to the primary: DATABASE_URL is a replica");
  assert.match(checkEndpoint("production", true, false, false)!, /RESEND_API_KEY/);
  assert.equal(checkEndpoint("production", true, false, true), null);
  assert.equal(checkEndpoint("staging", true, false, false), null);
});
