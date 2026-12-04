import assert from "node:assert/strict";
import type { PlannedNotice } from "../src/services/proPricingNotice";
import { readNotifiedFile, sha256Hex } from "./pro-pricing-cutover";
import { assertNoticeDateNotPassed, notifiedFromSentLog, parseNoticeArgs, readNoticePlan, readNoticeReport, readSentLog, runNoticeSend, samplesByVariant } from "./pro-pricing-notice";

// The command's guard rails (task #proj-commercial:#35): it plans from the
// approved cutover dry-run report only, sends exactly the approved plan file
// and nothing recomputed, and never sends one owner's letter twice.
const HASH = "b".repeat(64);
const REPORT = ["--report", "report.json", "--report-sha256", HASH, "--out", "plan.json"];
const PLAN = ["--plan", "plan.json", "--plan-sha256", HASH];

test("a plan run by default: D defaults to 12-14 in Beijing, dates are written in Beijing time", () => {
  const args = parseNoticeArgs(["--", ...REPORT, "--samples", "samples", "--include-prepaid"]);
  assert.equal(args.mode, "plan");
  if (args.mode !== "plan") return;
  assert.deepEqual([args.report, args.reportSha256, args.out, args.samples, args.includePrepaid, args.timeZone], ["report.json", HASH, "plan.json", "samples", true, "Asia/Shanghai"]);
  assert.equal(args.switchAt.toISOString(), "2026-12-13T16:00:00.000Z");
  const other = parseNoticeArgs([...REPORT, "--switch-at", "2026-12-15T00:00:00Z", "--time-zone", "UTC"]);
  assert.equal(other.mode === "plan" && other.switchAt.toISOString(), "2026-12-15T00:00:00.000Z");
});

test("a test and a send read only the approved plan file, and a send records what it sent", () => {
  assert.deepEqual(parseNoticeArgs([...PLAN, "--test-to", "till@raft.build"]), { mode: "test", plan: "plan.json", planSha256: HASH, testTo: "till@raft.build" });
  assert.deepEqual(parseNoticeArgs(["--plan", "plan.json", "--plan-sha256", HASH.toUpperCase(), "--send", "--sent-log", "sent.jsonl", "--notified-out", "notified.json"]), { mode: "send", plan: "plan.json", planSha256: HASH, sentLog: "sent.jsonl", notifiedOut: "notified.json" });
  assert.throws(() => parseNoticeArgs([...PLAN, "--send"]), /--send needs --sent-log/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--send", "--sent-log", "s"]), /--send needs --notified-out <file>: written from the sent log/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--test-to", "a@b.co", "--sent-log", "s"]), /--sent-log: are for --send/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--test-to", "a@b.co", "--notified-out", "n.json"]), /--notified-out: are for --send/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--send", "--sent-log", "s", "--test-to", "a@b.co"]), /separate runs/);
  assert.throws(() => parseNoticeArgs(["--send", "--sent-log", "s"]), /--plan and --plan-sha256 are required/);
  // Nothing that would change what is sent: no report, no switch day, no zone.
  assert.throws(() => parseNoticeArgs([...PLAN, "--send", "--sent-log", "s", "--report", "report.json"]), /--report: a test or a send reads only the approved plan file/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--test-to", "a@b.co", "--time-zone", "UTC", "--include-prepaid"]), /--time-zone, --include-prepaid: a test or a send/);
});

test("missing or wrong guard rails are refused before anything is read", () => {
  assert.throws(() => parseNoticeArgs([]), /--report and --report-sha256 are required/);
  assert.throws(() => parseNoticeArgs(["--report", "report.json", "--report-sha256", "abc", "--out", "p"]), /--report-sha256 must be a 64-character SHA-256/);
  assert.throws(() => parseNoticeArgs(["--report", "report.json", "--report-sha256", HASH]), /--out <plan file> is required/);
  // The plan run no longer writes it: only the send knows who was mailed.
  assert.throws(() => parseNoticeArgs([...REPORT, "--notified-out", "notified.json"]), /--notified-out: the send writes the notified file now, from its sent log/);
  assert.throws(() => parseNoticeArgs([...REPORT, "--plan-sha256", HASH]), /are for --test-to and --send/);
  assert.throws(() => parseNoticeArgs([...REPORT, "--switch-at", "2026-12-14T00:00"]), /with its zone/);
  assert.throws(() => parseNoticeArgs([...REPORT, "--time-zone", "Mars/Olympus"]), /not a time zone/);
  assert.throws(() => parseNoticeArgs([...PLAN, "--test-to", "two@a.co,three@b.co"]), /one email address/);
  assert.throws(() => parseNoticeArgs([...REPORT, "--apply"]), /Unknown argument: --apply/);
});

test("the plan comes only from the exact report that was approved, made with what the notice needs", () => {
  const body = { kind: "dry_run", noticeAt: "2026-11-30T16:00:00.000Z", includeAnnual: true, rows: [] };
  const report = Buffer.from(`${JSON.stringify(body, null, 2)}\n`);
  const args = { report: "report.json", reportSha256: sha256Hex(report) };
  assert.deepEqual(readNoticeReport(report, args), { noticeAt: new Date("2026-11-30T16:00:00.000Z"), rows: [] });
  const edited = Buffer.from(report.toString().replace('"rows": []', '"rows": [ ]'));
  assert.throws(() => readNoticeReport(edited, args), /has SHA-256 [0-9a-f]{64}, not the approved/);
  const withoutAnnual = Buffer.from(JSON.stringify({ ...body, includeAnnual: false }));
  assert.throws(() => readNoticeReport(withoutAnnual, { ...args, reportSha256: sha256Hex(withoutAnnual) }), /report\.json: the report was made without --include-annual/);
});

test("a test or a send reads the exact plan file approved; a send after the notice day is refused", () => {
  const plan = Buffer.from(JSON.stringify({ kind: "notice_plan", noticeAt: "2026-11-30T16:00:00.000Z", timeZone: "Asia/Shanghai", notices: [], held: [] }));
  const args = { plan: "plan.json", planSha256: sha256Hex(plan) };
  assert.equal(readNoticePlan(plan, args).timeZone, "Asia/Shanghai");
  assert.throws(() => readNoticePlan(plan, { ...args, planSha256: HASH }), /send only the plan that was approved/);
  const report = Buffer.from(JSON.stringify({ kind: "dry_run", rows: [] }));
  assert.throws(() => readNoticePlan(report, { ...args, planSha256: sha256Hex(report) }), /is not a notice plan file/);
  const noticeAt = new Date("2026-11-30T16:00:00.000Z");
  assertNoticeDateNotPassed(noticeAt, new Date("2026-12-01T15:59:00.000Z"));
  assert.throws(() => assertNoticeDateNotPassed(noticeAt, new Date("2026-12-01T16:00:01.000Z")), /the notice date has passed .* rerun the dry run with the actual notice date, and the cutover must use that date too/);
});

test("the sent log lists each email sent; samples take the first few of each variant", () => {
  const log = readSentLog(`${JSON.stringify({ serverId: "s1", userId: "u1", emailId: "e1" })}\n\n${JSON.stringify({ serverId: "s2", userId: "u2" })}\n`);
  assert.deepEqual(log.map((entry) => [entry.serverId, entry.userId, entry.emailId ?? null]), [["s1", "u1", "e1"], ["s2", "u2", null]]);
  const notices = ["a", "b", "a", "a", "b"].map((variant, i) => ({ serverId: `s${i}`, variant }) as PlannedNotice);
  assert.deepEqual(samplesByVariant(notices, 2).map((n) => n.serverId), ["s0", "s1", "s2", "s4"]);
});

/** A plan of three servers: s1 (two owners), s2 (prepaid, no subscription), s3. */
function sendPlan() {
  const owner = (userId: string) => ({ userId, name: userId, email: `${userId}@example.com` });
  const notice = (serverId: string, stripeSubscriptionId: string | null, owners: string[]) => ({
    serverId, stripeSubscriptionId, serverName: serverId, letter: stripeSubscriptionId ? "same" : "prepaid", variant: "same.monthly", from: "same",
    recipients: owners.map(owner),
    values: { interval: "monthly", people: 1, seatsNow: 2, currentCents: 2000, newCents: 2000, startsAt: "2026-12-13T16:00:00.000Z", switchAt: "2026-12-13T16:00:00.000Z",
      firstNewChargeAt: null, oldPriceRenewalAt: null, nextRenewalAt: null, refundCents: null, endsAt: null, prepaidEndsAt: "2027-03-03T00:00:00.000Z", overbought: false },
  }) as PlannedNotice;
  return { report: "report.json", reportSha256: HASH, noticeAt: "2026-11-30T16:00:00.000Z", timeZone: "Asia/Shanghai", notices: [notice("s1", "sub_1", ["u1", "u2"]), notice("s2", null, ["u3"]), notice("s3", "sub_3", ["u4"])] };
}

test("a send that stops after N writes a notified file of exactly the subscriptions mailed, incomplete; the resumed send completes it", async () => {
  const plan = sendPlan();
  const planSha256 = "f".repeat(64);
  const lines: string[] = [];
  const to: string[] = [];
  const run = (failAt: number | null) => runNoticeSend({
    plan, planSha256, log: readSentLog(lines.join("")),
    send: async (address) => {
      if (failAt !== null && to.length === failAt) throw new Error("Resend 500");
      to.push(address);
      return `email_${to.length}`;
    },
    appendLog: (line) => lines.push(line),
    pause: async () => {},
    now: () => new Date("2026-12-01T01:00:00.000Z"),
  });
  // The first owner of s1 goes out, then the provider fails on the second.
  assert.deepEqual(await run(1), { sent: 1, skipped: 0, stopped: "server s1, owner u2: Resend 500" });
  const partial = notifiedFromSentLog(plan, planSha256, readSentLog(lines.join("")), new Date("2026-12-01T01:00:00.000Z"));
  // One owner of s1 was mailed, so s1 is notified; s3 is not yet.
  assert.deepEqual([partial.complete, partial.emails, partial.subscriptions], [false, { sent: 1, total: 4 }, [{ stripeSubscriptionId: "sub_1", serverId: "s1" }]]);
  // The log line names the subscription and the plan, and Resend's id for a bounce lookup.
  assert.deepEqual(JSON.parse(lines[0]), { serverId: "s1", userId: "u1", stripeSubscriptionId: "sub_1", planSha256, email: "u1@example.com", variant: "same.monthly", emailId: "email_1", sentAt: "2026-12-01T01:00:00.000Z" });

  // The rerun skips what went out and sends the rest.
  assert.deepEqual(await run(null), { sent: 3, skipped: 1, stopped: null });
  assert.deepEqual(to, ["u1@example.com", "u2@example.com", "u3@example.com", "u4@example.com"]);
  const full = notifiedFromSentLog(plan, planSha256, readSentLog(lines.join("")), new Date());
  // Prepaid time has no subscription to list.
  assert.deepEqual([full.complete, full.emails, full.subscriptions.map((sub) => sub.stripeSubscriptionId)], [true, { sent: 4, total: 4 }, ["sub_1", "sub_3"]]);
  // The cutover reads it back as complete.
  const read = readNotifiedFile(Buffer.from(JSON.stringify(full)), "notified.json", new Date(plan.noticeAt));
  assert.deepEqual([read.complete, [...read.subscriptionIds]], [true, ["sub_1", "sub_3"]]);
  assert.equal(readNotifiedFile(Buffer.from(JSON.stringify(partial)), "notified.json", new Date(plan.noticeAt)).complete, false);
});

test("a sent log from another plan is refused, not counted as notified", () => {
  const plan = sendPlan();
  const other = [{ serverId: "s1", userId: "u1", planSha256: "a".repeat(64) }];
  assert.throws(() => notifiedFromSentLog(plan, "f".repeat(64), other, new Date()), /a line from another plan/);
  const wrongSub = [{ serverId: "s1", userId: "u1", stripeSubscriptionId: "sub_other" }];
  assert.throws(() => notifiedFromSentLog(plan, "f".repeat(64), wrongSub, new Date()), /names sub_other for server s1, the plan sub_1/);
  // An older line without the subscription is mapped through the plan.
  assert.deepEqual(notifiedFromSentLog(plan, "f".repeat(64), [{ serverId: "s3", userId: "u4" }], new Date()).subscriptions, [{ stripeSubscriptionId: "sub_3", serverId: "s3" }]);
});
