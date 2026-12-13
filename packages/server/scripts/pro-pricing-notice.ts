#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Sends the per-person Pro pricing notice (task #proj-commercial:#35): one
 * email to each owner of each paid server, saying what changes for that server
 * on the switch day. Who gets which letter: src/services/proPricingNotice.ts;
 * wording: src/services/proPricingNoticeEmail.ts; runbook:
 * docs/billing/per-person-pricing.md ("Notice emails"). Run by a person.
 *
 * It writes nothing to the database or Stripe; the only thing it sends is mail.
 *
 * Modes, in the order they are used:
 *   plan (the default): from the cutover's dry-run report (approved by its
 *     SHA-256) and, from the database, server names, owners and prepaid Pro time
 *     (SELECT only), write every planned email and every held server to --out,
 *     and with --samples up to 3 rendered emails per variant without recipients,
 *     both from the same plan. Warns about rows the cutover would move that get
 *     no letter. Prints a summary and the plan file's SHA-256.
 *   --test-to <address>: from the approved plan file, one email per variant
 *     ("[TEST]" subject) to that address only.
 *   --send --sent-log <file> --notified-out <file>: from the approved plan
 *     file, every email in it, one at a time; each send is appended to the log
 *     and never repeated. Reads nothing else: what goes out is exactly what was
 *     approved. At the end of every run, finished or stopped, it rewrites the
 *     notified file from the whole sent log: only the subscriptions at least
 *     one of whose owners was mailed, and `complete` only when every email in
 *     the plan went out. The cutover moves no dearer subscription that isn't
 *     in it (no dearer move without a notice), and its apply refuses an
 *     incomplete one.
 *
 * A later batch (cindyz, 12-01: subscriptions started after the notice went
 * out): the plan run and the send also take `--earlier-sent-log <the earlier
 * send's sent log> --earlier-sent-log-sha256 <its hash>`. Every server that
 * log mailed is held (`notified_before`), and the send refuses to start if
 * any server in the plan is in it. The batch has its own report (its own
 * --notice-at), plan, sent log and notified file; the cutover refuses a
 * notified file whose notice time isn't its --notice-at, so the earlier
 * notice's runs never read this one.
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @botiverse/raft-server ops:pro-pricing-notice -- --report report.json --report-sha256 <hash> [--switch-at <ISO>] [--include-prepaid] [--time-zone Asia/Shanghai] --out plan.json [--samples dir]
 *   RESEND_API_KEY=... pnpm ... ops:pro-pricing-notice -- --plan plan.json --plan-sha256 <hash> --test-to someone@raft.build
 *   RESEND_API_KEY=... pnpm ... ops:pro-pricing-notice -- --plan plan.json --plan-sha256 <hash> --send --sent-log sent.jsonl --notified-out notified.json
 *   A later batch: add --earlier-sent-log <file> --earlier-sent-log-sha256 <hash> to the plan run and to the send.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { PRO_PREPAID_GRACE_DAYS } from "@botiverse/raft-shared";
import { closeDatabase, getDb, initDatabase } from "../src/db";
import { prepaidProPurchases, serverMembers, servers, users } from "../src/db/schema";
import { sendBillingNoticeEmail } from "../src/services/emailService";
import { getServerBillingEntitlements } from "../src/services/planService";
import type { CutoverReportRow } from "../src/services/proPricingCutover";
import {
  checkNoticeReport,
  noticeIdempotencyKey,
  planProPricingNotices,
  summarizeNoticePlan,
  type HeldNotice,
  type NoticePlan,
  type NotNotified,
  type NoticePlanSummary,
  type NoticePrepaidGrant,
  type NoticeServer,
  type PlannedNotice,
} from "../src/services/proPricingNotice";
import { NOTICE_DEFAULT_TIME_ZONE, renderProPricingNoticeEmail } from "../src/services/proPricingNoticeEmail";
import { sha256Hex } from "./pro-pricing-cutover";

/** D, as cindyz set it (#proj-commercial:64009574): midnight in Beijing. */
export const DEFAULT_SWITCH_AT = "2026-12-14T00:00:00+08:00";
const SEND_PAUSE_MS = 600;
const SAMPLES_PER_VARIANT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** An earlier send's sent log, by its hash: a later batch skips every server it mailed. */
export interface EarlierSentLogArg {
  file: string;
  sha256: string;
}

export type NoticeArgs =
  | { mode: "plan"; report: string; reportSha256: string; switchAt: Date; timeZone: string; includePrepaid: boolean; out: string; samples: string | null; earlierSentLog: EarlierSentLogArg | null }
  | { mode: "test"; plan: string; planSha256: string; testTo: string }
  | { mode: "send"; plan: string; planSha256: string; sentLog: string; notifiedOut: string; earlierSentLog: EarlierSentLogArg | null };

const USAGE = [
  "Usage: pro-pricing-notice --report <cutover dry-run report> --report-sha256 <its approved hash> [--switch-at <ISO>] [--include-prepaid] [--time-zone <IANA>] --out <plan file> [--samples <dir>]",
  "     | pro-pricing-notice --plan <plan file> --plan-sha256 <its approved hash> --test-to <address>",
  "     | pro-pricing-notice --plan <plan file> --plan-sha256 <its approved hash> --send --sent-log <file> --notified-out <file>",
  "     A later batch: the plan run and the send also take --earlier-sent-log <file> --earlier-sent-log-sha256 <its hash>",
].join("\n");

const hash = (flag: string, text: string) => {
  const value = text.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`${flag} must be a 64-character SHA-256`);
  return value;
};

export function parseNoticeArgs(argv: readonly string[]): NoticeArgs {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const given = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--include-prepaid" || arg === "--send") {
      given.set(arg, true);
      continue;
    }
    if (!["--report", "--report-sha256", "--switch-at", "--time-zone", "--out", "--notified-out", "--samples", "--plan", "--plan-sha256", "--test-to", "--sent-log", "--earlier-sent-log", "--earlier-sent-log-sha256"].includes(arg)) {
      throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
    }
    const next = args[++i];
    if (!next || next.startsWith("--")) throw new Error(`${arg} needs a value\n${USAGE}`);
    given.set(arg, next);
  }
  const text = (flag: string) => (typeof given.get(flag) === "string" ? (given.get(flag) as string) : null);
  const refuse = (flags: string[], why: string) => {
    const wrong = flags.filter((flag) => given.has(flag));
    if (wrong.length > 0) throw new Error(`${wrong.join(", ")}: ${why}\n${USAGE}`);
  };
  const earlier = (): EarlierSentLogArg | null => {
    const file = text("--earlier-sent-log");
    const sha = text("--earlier-sent-log-sha256");
    if (!file && !sha) return null;
    if (!file || !sha) throw new Error(`--earlier-sent-log and --earlier-sent-log-sha256 go together: the earlier send's log, by the hash its operator gave\n${USAGE}`);
    return { file, sha256: hash("--earlier-sent-log-sha256", sha) };
  };

  if (given.has("--send") || given.has("--test-to")) {
    refuse(["--report", "--report-sha256", "--switch-at", "--time-zone", "--include-prepaid", "--out", "--samples"], "a test or a send reads only the approved plan file, made by the plan run");
    const plan = text("--plan");
    const planSha = text("--plan-sha256");
    if (!plan || !planSha) throw new Error(`--plan and --plan-sha256 are required: only the approved plan file is sent\n${USAGE}`);
    const planSha256 = hash("--plan-sha256", planSha);
    if (given.has("--send") && given.has("--test-to")) throw new Error(`--send and --test-to are separate runs: test first, then send\n${USAGE}`);
    if (given.has("--send")) {
      const sentLog = text("--sent-log");
      if (!sentLog) throw new Error(`--send needs --sent-log <file>: it records each email sent, so a rerun never sends one twice\n${USAGE}`);
      const notifiedOut = text("--notified-out");
      if (!notifiedOut) throw new Error(`--send needs --notified-out <file>: written from the sent log at the end of every run, the only list of subscriptions the cutover may move dearer\n${USAGE}`);
      return { mode: "send", plan, planSha256, sentLog, notifiedOut, earlierSentLog: earlier() };
    }
    refuse(["--sent-log", "--notified-out"], "are for --send");
    refuse(["--earlier-sent-log", "--earlier-sent-log-sha256"], "are for the plan run and --send");
    const testTo = text("--test-to")!;
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(testTo)) throw new Error("--test-to must be one email address");
    return { mode: "test", plan, planSha256, testTo };
  }

  refuse(["--notified-out"], "the send writes the notified file now, from its sent log, so it names only owners actually mailed; the plan run doesn't");
  refuse(["--plan", "--plan-sha256", "--sent-log"], "are for --test-to and --send");
  const report = text("--report");
  const reportSha = text("--report-sha256");
  const out = text("--out");
  if (!report || !reportSha) throw new Error(`--report and --report-sha256 are required: the emails say what the approved cutover dry run decided\n${USAGE}`);
  if (!out) throw new Error(`--out <plan file> is required: the test and the send read only that file\n${USAGE}`);
  const switchText = text("--switch-at") ?? DEFAULT_SWITCH_AT;
  const switchAt = new Date(switchText);
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(switchText) || Number.isNaN(switchAt.getTime())) {
    throw new Error("--switch-at must be an ISO timestamp with its zone, e.g. 2026-12-14T00:00:00+08:00");
  }
  const timeZone = text("--time-zone") ?? NOTICE_DEFAULT_TIME_ZONE;
  try {
    new Date(0).toLocaleDateString("en-US", { timeZone });
  } catch {
    throw new Error(`--time-zone ${timeZone} is not a time zone, e.g. Asia/Shanghai`);
  }
  return { mode: "plan", report, reportSha256: hash("--report-sha256", reportSha), switchAt, timeZone, includePrepaid: given.has("--include-prepaid"), out, samples: text("--samples"), earlierSentLog: earlier() };
}

/** The cutover dry-run report, from the exact bytes hashed: the approved one, with every field the notice needs. */
export function readNoticeReport(bytes: Buffer, args: { report: string; reportSha256: string }): { noticeAt: Date; rows: CutoverReportRow[] } {
  const actual = sha256Hex(bytes);
  if (actual !== args.reportSha256) throw new Error(`${args.report} has SHA-256 ${actual}, not the approved ${args.reportSha256}: use only the report that was approved`);
  try {
    return checkNoticeReport(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    throw new Error(`${args.report}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What the plan run writes, and the test and the send read back. */
export interface NoticePlanFile {
  kind: "notice_plan";
  generatedAt: string;
  report: string;
  reportSha256: string;
  switchAt: string;
  noticeAt: string;
  timeZone: string;
  includePrepaid: boolean;
  summary: NoticePlanSummary;
  notices: PlannedNotice[];
  held: HeldNotice[];
  /** Rows the cutover would move that get no letter (the warning). */
  notNotified: NotNotified[];
  /** A later batch: the earlier send's log whose servers it holds (`notified_before`); absent or null for a first notice. */
  earlierSentLog?: { file: string; sha256: string; servers: number } | null;
}

/** The plan file, from the exact bytes hashed: the approved one. */
export function readNoticePlan(bytes: Buffer, args: { plan: string; planSha256: string }): NoticePlanFile {
  const actual = sha256Hex(bytes);
  if (actual !== args.planSha256) throw new Error(`${args.plan} has SHA-256 ${actual}, not the approved ${args.planSha256}: send only the plan that was approved`);
  const plan = JSON.parse(bytes.toString("utf8")) as Partial<NoticePlanFile>;
  if (plan.kind !== "notice_plan" || !Array.isArray(plan.notices) || typeof plan.noticeAt !== "string" || typeof plan.timeZone !== "string" || Number.isNaN(new Date(plan.noticeAt).getTime())) {
    throw new Error(`${args.plan} is not a notice plan file`);
  }
  return plan as NoticePlanFile;
}

/** A send long after the notice time would break the 30 days the cutover counts from it. */
export function assertNoticeDateNotPassed(noticeAt: Date, now: Date): void {
  if (now.getTime() > noticeAt.getTime() + DAY_MS) {
    throw new Error(`the notice date has passed (${noticeAt.toISOString()}): rerun the dry run with the actual notice date, and the cutover must use that date too`);
  }
}

/** One line of the sent log: one owner's email that went out. */
export interface SentLogEntry {
  serverId: string;
  userId: string;
  /** The subscription the letter was about (null for prepaid time); older lines may lack it: the plan maps the server to it. */
  stripeSubscriptionId?: string | null;
  planSha256?: string;
  email?: string;
  variant?: string;
  /** Resend's id: what a bounce lookup goes by. */
  emailId?: string | null;
  sentAt?: string;
}

/** Every email an earlier --send run sent, from its log. */
export function readSentLog(text: string): SentLogEntry[] {
  const entries: SentLogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as Partial<SentLogEntry>;
    if (entry.serverId && entry.userId) entries.push(entry as SentLogEntry);
  }
  return entries;
}

/**
 * An earlier send's log, from the exact bytes hashed: each server it mailed,
 * with the subscriptions its letters were about (null for prepaid time). Every
 * line must name its subscription and its plan (logs written since 11-27 do).
 */
export function readEarlierSentLog(bytes: Buffer, arg: EarlierSentLogArg): Map<string, Set<string | null>> {
  const actual = sha256Hex(bytes);
  if (actual !== arg.sha256) throw new Error(`${arg.file} has SHA-256 ${actual}, not ${arg.sha256}: use the earlier send's log its operator named`);
  const entries = readSentLog(bytes.toString("utf8"));
  if (entries.length === 0) throw new Error(`${arg.file} names no email sent: it isn't the earlier send's log`);
  const servers = new Map<string, Set<string | null>>();
  for (const entry of entries) {
    if (entry.stripeSubscriptionId === undefined || !entry.planSha256) throw new Error(`${arg.file}: a line for server ${entry.serverId} doesn't name its subscription and plan`);
    const subscriptions = servers.get(entry.serverId) ?? new Set<string | null>();
    subscriptions.add(entry.stripeSubscriptionId);
    servers.set(entry.serverId, subscriptions);
  }
  return servers;
}

/**
 * Before a send: a later batch's plan goes out only beside the same earlier
 * log it was made from, and never to a server that log already mailed.
 */
export function checkEarlierSend(plan: Pick<NoticePlanFile, "notices" | "earlierSentLog">, given: { arg: EarlierSentLogArg; bytes: Buffer } | null): void {
  const planned = plan.earlierSentLog ?? null;
  if (!planned && !given) return;
  if (!given) throw new Error(`this plan skips the servers of an earlier send: give the send --earlier-sent-log ${planned!.file} --earlier-sent-log-sha256 ${planned!.sha256} too`);
  if (!planned) throw new Error("this plan was made without --earlier-sent-log: send it without one");
  if (given.arg.sha256 !== planned.sha256) throw new Error(`the plan was made beside the earlier log with SHA-256 ${planned.sha256}, not ${given.arg.sha256}`);
  const mailed = readEarlierSentLog(given.bytes, given.arg);
  const again = plan.notices.filter((notice) => mailed.has(notice.serverId)).map((notice) => notice.serverId);
  if (again.length > 0) throw new Error(`${again.length} server(s) in this plan were mailed by the earlier send (${again.join(", ")}): nothing sent`);
}

/** A sent log belongs to one plan: a line from another plan, or naming another subscription for a server, is refused. */
export function checkSentLogForPlan(plan: Pick<NoticePlanFile, "notices">, planSha256: string, log: readonly SentLogEntry[]): void {
  const subscriptionOf = new Map(plan.notices.map((notice) => [notice.serverId, notice.stripeSubscriptionId]));
  for (const entry of log) {
    if (entry.planSha256 && entry.planSha256 !== planSha256) throw new Error(`the sent log has a line from another plan (SHA-256 ${entry.planSha256}): use the log of this plan's send`);
    const planned = subscriptionOf.get(entry.serverId);
    if (entry.stripeSubscriptionId && planned !== undefined && entry.stripeSubscriptionId !== planned) {
      throw new Error(`the sent log names ${entry.stripeSubscriptionId} for server ${entry.serverId}, the plan ${planned}: use the log of this plan's send`);
    }
  }
}

/**
 * The cutover's --notified file, from the whole sent log: every subscription
 * in the plan at least one of whose owners was mailed (prepaid time has none),
 * and `complete` only when every email in the plan went out. Rewritten at the
 * end of every send run, so it never names anyone not yet mailed.
 */
export function notifiedFromSentLog(plan: Pick<NoticePlanFile, "report" | "reportSha256" | "noticeAt" | "notices">, planSha256: string, log: readonly SentLogEntry[], now: Date) {
  checkSentLogForPlan(plan, planSha256, log);
  const sent = new Set(log.map((entry) => sentKey(entry.serverId, entry.userId)));
  let total = 0;
  let done = 0;
  const subscriptions: Array<{ stripeSubscriptionId: string; serverId: string }> = [];
  for (const notice of plan.notices) {
    const mailed = notice.recipients.filter((owner) => sent.has(sentKey(notice.serverId, owner.userId))).length;
    total += notice.recipients.length;
    done += mailed;
    if (mailed > 0 && notice.stripeSubscriptionId) subscriptions.push({ stripeSubscriptionId: notice.stripeSubscriptionId, serverId: notice.serverId });
  }
  return {
    kind: "notice_notified" as const,
    generatedAt: now.toISOString(),
    report: plan.report,
    reportSha256: plan.reportSha256,
    planSha256,
    noticeAt: plan.noticeAt,
    complete: done === total,
    emails: { sent: done, total },
    subscriptions,
  };
}

/**
 * Sends every email of the plan not in the log yet, one at a time, appending a
 * log line after each. Stops at the first failure and says where. `send` and
 * `appendLog` are the provider and the log file (injected for tests).
 */
export async function runNoticeSend(input: {
  plan: Pick<NoticePlanFile, "notices" | "timeZone">;
  planSha256: string;
  log: readonly SentLogEntry[];
  send: (to: string, email: { subject: string; html: string; text: string }, idempotencyKey: string) => Promise<string | null>;
  appendLog: (line: string) => void;
  pause: () => Promise<void>;
  now?: () => Date;
}): Promise<{ sent: number; skipped: number; stopped: string | null }> {
  const now = input.now ?? (() => new Date());
  const done = new Set(input.log.map((entry) => sentKey(entry.serverId, entry.userId)));
  let sent = 0;
  let skipped = 0;
  for (const notice of input.plan.notices) {
    const email = renderProPricingNoticeEmail(notice, { timeZone: input.plan.timeZone });
    for (const owner of notice.recipients) {
      if (done.has(sentKey(notice.serverId, owner.userId))) {
        skipped += 1;
        continue;
      }
      let emailId: string | null;
      try {
        emailId = await input.send(owner.email, email, noticeIdempotencyKey(notice.serverId, owner.userId));
      } catch (error) {
        return { sent, skipped, stopped: `server ${notice.serverId}, owner ${owner.userId}: ${error instanceof Error ? error.message : String(error)}` };
      }
      const entry: SentLogEntry = {
        serverId: notice.serverId, userId: owner.userId, stripeSubscriptionId: notice.stripeSubscriptionId, planSha256: input.planSha256,
        email: owner.email, variant: notice.variant, emailId, sentAt: now().toISOString(),
      };
      input.appendLog(`${JSON.stringify(entry)}\n`);
      done.add(sentKey(notice.serverId, owner.userId));
      sent += 1;
      await input.pause();
    }
  }
  return { sent, skipped, stopped: null };
}

export function sentKey(serverId: string, userId: string): string {
  return `${serverId}:${userId}`;
}

/** The first notice of each variant, up to `perVariant`, in plan order. */
export function samplesByVariant(notices: readonly PlannedNotice[], perVariant: number): PlannedNotice[] {
  const taken = new Map<string, number>();
  return notices.filter((notice) => {
    const n = taken.get(notice.variant) ?? 0;
    if (n >= perVariant) return false;
    taken.set(notice.variant, n + 1);
    return true;
  });
}

/**
 * Names and owners now. An owner needs a live account (not retired) and a
 * usable address (a deleted account's is `deleted+<id>@invalid`). SELECT only.
 */
async function readNoticeServers(serverIds: readonly string[]): Promise<Map<string, NoticeServer>> {
  const db = getDb();
  const result = new Map<string, NoticeServer>();
  if (serverIds.length === 0) return result;
  const ids = [...new Set(serverIds)];
  const named = await db.select({ id: servers.id, name: servers.name }).from(servers).where(and(inArray(servers.id, ids), isNull(servers.deletedAt)));
  for (const server of named) result.set(server.id, { serverId: server.id, name: server.name, owners: [] });
  const owners = await db.select({ serverId: serverMembers.serverId, userId: users.id, email: users.email, name: users.name, displayName: users.displayName })
    .from(serverMembers).innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(inArray(serverMembers.serverId, ids), eq(serverMembers.role, "owner"), isNull(users.retiredAt)));
  for (const owner of owners.sort((a, b) => a.userId.localeCompare(b.userId))) {
    if (!owner.email.includes("@") || owner.email.endsWith("@invalid")) continue;
    result.get(owner.serverId)?.owners.push({ userId: owner.userId, name: owner.displayName ?? owner.name, email: owner.email });
  }
  return result;
}

/** Servers whose Pro comes from prepaid time now (not a subscription, founder or partner plan). SELECT only. */
async function readPrepaidGrants(now: Date): Promise<NoticePrepaidGrant[]> {
  const db = getDb();
  const candidates = (await db.selectDistinct({ serverId: prepaidProPurchases.serverId }).from(prepaidProPurchases).where(and(
    eq(prepaidProPurchases.status, "paid"),
    gt(prepaidProPurchases.endsAt, new Date(now.getTime() - PRO_PREPAID_GRACE_DAYS * DAY_MS)),
  ))).flatMap((row) => (row.serverId ? [row.serverId] : []));
  if (candidates.length === 0) return [];
  const entitlements = await getServerBillingEntitlements(db, candidates, now);
  return [...entitlements].flatMap(([serverId, entitlement]) => entitlement.source === "prepaid" && entitlement.prepaid
    ? [{ serverId, endsAt: new Date(entitlement.prepaid.endsAt), seatQuantity: entitlement.prepaid.seatQuantity, inGrace: entitlement.prepaid.inGrace }]
    : []);
}

async function planRun(args: Extract<NoticeArgs, { mode: "plan" }>): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required (a read replica is enough: this only reads)");
  const report = readNoticeReport(readFileSync(args.report), args);
  const notifiedBefore = args.earlierSentLog ? readEarlierSentLog(readFileSync(args.earlierSentLog.file), args.earlierSentLog) : undefined;
  const now = new Date();
  await initDatabase(process.env.DATABASE_URL, undefined, { log: () => {} });
  let plan: NoticePlan;
  try {
    const prepaid = args.includePrepaid ? await readPrepaidGrants(now) : [];
    const known = await readNoticeServers([...report.rows.map((row) => row.serverId), ...prepaid.map((grant) => grant.serverId)]);
    plan = planProPricingNotices({ rows: report.rows, prepaid, servers: known, options: { switchAt: args.switchAt, noticeAt: report.noticeAt }, notifiedBefore });
  } finally {
    await closeDatabase();
  }
  const summary = summarizeNoticePlan(plan);
  const file: NoticePlanFile = {
    kind: "notice_plan",
    generatedAt: now.toISOString(),
    report: args.report,
    reportSha256: args.reportSha256,
    switchAt: args.switchAt.toISOString(),
    noticeAt: report.noticeAt.toISOString(),
    timeZone: args.timeZone,
    includePrepaid: args.includePrepaid,
    summary,
    notices: plan.notices,
    held: plan.held,
    notNotified: plan.notNotified,
    earlierSentLog: args.earlierSentLog && notifiedBefore ? { ...args.earlierSentLog, servers: notifiedBefore.size } : null,
  };
  const text = `${JSON.stringify(file, null, 2)}\n`;
  writeFileSync(args.out, text);
  const planSha256 = sha256Hex(text);
  if (args.samples) {
    mkdirSync(args.samples, { recursive: true });
    const numbered = new Map<string, number>();
    for (const notice of samplesByVariant(file.notices, SAMPLES_PER_VARIANT)) {
      const n = (numbered.get(notice.variant) ?? 0) + 1;
      numbered.set(notice.variant, n);
      const email = renderProPricingNoticeEmail(notice, { timeZone: file.timeZone });
      writeFileSync(join(args.samples, `${notice.variant}-${n}.html`), email.html);
      writeFileSync(join(args.samples, `${notice.variant}-${n}.txt`), `Subject: ${email.subject}\n\n${email.text}`);
    }
  }
  console.error(`notice plan: ${summary.servers} servers, ${summary.emails} emails; nothing sent. ${JSON.stringify(summary.byVariant)} held ${plan.held.length} ${JSON.stringify(summary.held)}; the cutover would move but no letter ${summary.notNotified}`);
  if (summary.notNotified > 0) {
    const listed = plan.notNotified.map((n) => `${n.stripeSubscriptionId} (${n.reason})`).join(", ");
    console.error(`WARNING: ${summary.notNotified} subscription(s) the cutover would move get no notice email: ${listed}. They won't be in the notified file the send writes: a dearer one is never moved and keeps the old price until someone sends it a notice (cindyz); a cheaper or same one is moved without a letter.`);
    if (plan.notNotified.some((n) => n.reason === "notified_before")) {
      console.error("notified_before there: the earlier send mailed that server about another subscription, so this one is on neither notified list.");
    }
  }
  if (file.earlierSentLog) console.error(`later batch: ${summary.held.notified_before ?? 0} server(s) held because the earlier send (${file.earlierSentLog.servers} servers) mailed them`);
  // What the approval names, and what --test-to and --send must be given.
  console.error(`plan SHA-256: ${planSha256}`);
}

async function testRun(args: Extract<NoticeArgs, { mode: "test" }>): Promise<void> {
  const plan = readNoticePlan(readFileSync(args.plan), args);
  for (const notice of samplesByVariant(plan.notices, 1)) {
    const email = renderProPricingNoticeEmail(notice, { timeZone: plan.timeZone });
    const id = await sendBillingNoticeEmail(args.testTo, { ...email, subject: `[TEST] ${email.subject}` });
    console.error(`test ${notice.variant}: sent ${id ?? "(no id)"}`);
    await sleep(SEND_PAUSE_MS);
  }
}

async function sendRun(args: Extract<NoticeArgs, { mode: "send" }>): Promise<void> {
  const plan = readNoticePlan(readFileSync(args.plan), args);
  assertNoticeDateNotPassed(new Date(plan.noticeAt), new Date());
  checkEarlierSend(plan, args.earlierSentLog ? { arg: args.earlierSentLog, bytes: readFileSync(args.earlierSentLog.file) } : null);
  const readLog = () => (existsSync(args.sentLog) ? readSentLog(readFileSync(args.sentLog, "utf8")) : []);
  // Before anything goes out: an earlier send's log given as this one's would skip its owners and only fail at the end.
  checkSentLogForPlan(plan, args.planSha256, readLog());
  try {
    const result = await runNoticeSend({
      plan,
      planSha256: args.planSha256,
      log: readLog(),
      send: (to, email, key) => sendBillingNoticeEmail(to, email, key),
      appendLog: (line) => appendFileSync(args.sentLog, line),
      pause: () => sleep(SEND_PAUSE_MS),
    });
    if (result.stopped) {
      console.error(`STOPPED at ${result.stopped}. Sent ${result.sent} this run; rerun the same command to go on.`);
      process.exitCode = 1;
    }
    console.error(`sent ${result.sent}; already sent before ${result.skipped}; held in the plan ${plan.held.length} ${JSON.stringify(plan.summary.held)}`);
  } finally {
    // From the whole log on disk, however the run ended: it names only owners actually mailed.
    const notified = notifiedFromSentLog(plan, args.planSha256, readLog(), new Date());
    writeFileSync(args.notifiedOut, `${JSON.stringify(notified, null, 2)}\n`);
    console.error(notified.complete
      ? `all ${notified.emails.total} emails in the plan are sent; ${args.notifiedOut}: ${notified.subscriptions.length} subscriptions, complete`
      : `INCOMPLETE: ${notified.emails.total - notified.emails.sent} of ${notified.emails.total} emails not sent yet; ${args.notifiedOut} lists the ${notified.subscriptions.length} subscriptions mailed so far, complete: false (a cutover apply refuses it); rerun this command to finish`);
  }
}

async function main(): Promise<void> {
  const args = parseNoticeArgs(process.argv.slice(2));
  // Without a key the mail module prints mail to the console instead: never let a send look done.
  if (args.mode !== "plan" && !process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required to send");
  if (args.mode === "plan") await planRun(args);
  else if (args.mode === "test") await testRun(args);
  else await sendRun(args);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
