#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Moves existing Stripe subscriptions to per-person Pro pricing (person_v2,
 * task #proj-commercial:#35; rules in src/services/proPricingCutover.ts, Stripe
 * side in src/services/proPricingCutoverRun.ts, runbook in
 * docs/billing/per-person-pricing.md). Run by a person, or in production as a
 * one-off task a launcher starts (`--store`).
 *
 * `--mode dry-run` changes nothing: it writes a report of every subscription and
 * what would happen to it, and prints the report's SHA-256. cindyz or tygg
 * approve that report by its hash; `--mode apply --plan-sha256 <hash>` refuses
 * any other report, then moves only what the report listed, as it listed it,
 * and stops at the first failure or at a next invoice that isn't the price
 * decided. There is no default mode. Annual subscriptions move only with
 * --include-annual. Run it on Stripe test mode (staging) first, then a few with
 * --limit, then the rest; a second run after notice + 30 days moves the ones
 * that waited.
 *
 * Every launch prints one JSON line first (`"event":"launch"`: what it was
 * asked) and one last (`"event":"summary"`: counts only, no ids), also when it
 * fails. Then, before anything else touches Stripe beyond reading the Prices,
 * it probes the writes an apply makes and the reads its refund makes
 * (proPricingCutoverRun.ts); the dry run records the answers in its report, and
 * an apply refuses unless the report's and its own are all `allowed`.
 *
 * `--store <s3://bucket/prefix/ | file:///abs/dir/>` (a production one-off task
 * keeps no local files): the notified file is `<store>notified.json` (none
 * there: as without --notified), the dry run writes `<store>report-<sha256>.json`,
 * the apply reads `<store>report-<plan-sha256>.json` and writes
 * `<store>result-<launch time>.json` after every subscription. `--notified`,
 * `--plan` and `--out` are refused with it. Without it they work as below.
 *
 * `--notified <file>`: the notice's notified file (scripts/pro-pricing-notice.ts
 * --send ... --notified-out, rewritten from its sent log after every send run),
 * the subscriptions at least one of whose owners was mailed. No dearer move without a notice
 * (cindyz's 30-day rule): a subscription decided dearer (up or wait) that isn't
 * in it is listed as `not_notified` and never moved; it keeps the old price
 * until a notice is sent and a later run moves it. Cheaper and the same move
 * either way. The report records the file's SHA-256, and an apply refuses any
 * other notified file (or none when the report had one, or one when it had
 * none). A dry run without it is unchanged (the notice-day dry run is the
 * notice's input, so there is none yet), but an apply refuses a report made
 * without it that would move a dearer subscription, unless --allow-unnotified:
 * for staging / Stripe test mode only, never in production. An apply also
 * refuses a notified file whose send didn't finish (`complete: false`), unless
 * --allow-incomplete-notice: then only the subscriptions listed may move dearer.
 *
 * Usage:
 *   DATABASE_URL=... STRIPE_...=... pnpm --filter @botiverse/raft-server ops:pro-pricing-cutover -- --mode dry-run --notice-at <ISO> [--include-annual] [--notified notified.json] [--only sub_1,sub_2] --out report.json
 *   ... ops:pro-pricing-cutover -- --mode apply --notice-at <ISO> --plan report.json --plan-sha256 <hash> [--include-annual] --notified notified.json [--only ...] [--limit N] --out result.json
 *   ... ops:pro-pricing-cutover -- --mode dry-run|apply --notice-at <ISO> --include-annual --store s3://bucket/prefix/ [--plan-sha256 <hash> [--limit N]]
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type Stripe from "stripe";
import { closeDatabase, getDb, initDatabase } from "../src/db";
import { isStripeConfigured, stripeForPricingCutover } from "../src/services/billingService";
import type { StripePriceIds } from "../src/services/billingService";
import { decideProPricingCutover, summarizeProPricingCutover } from "../src/services/proPricingCutover";
import type { CutoverReportRow, CutoverSubscription } from "../src/services/proPricingCutover";
import {
  applyCutoverDecision,
  cutoverErrorText,
  cutoverRow,
  probeCutoverPermissions,
  probeNotAllowed,
  readCutoverSubscriptions,
  readPersonPrices,
  runApprovedCutover,
} from "../src/services/proPricingCutoverRun";
import type { CutoverApplyDecision, CutoverMoveOutcome, CutoverProbe, CutoverRunResult } from "../src/services/proPricingCutoverRun";
import { openCutoverStore, parseCutoverStoreUrl } from "../src/services/proPricingCutoverStore";
import type { CutoverStore } from "../src/services/proPricingCutoverStore";

export type CutoverMode = "dry-run" | "apply";

export type CutoverArgs = {
  mode: CutoverMode;
  noticeAt: Date;
  plan: string | null;
  planSha256: string | null;
  includeAnnual: boolean;
  only: Set<string> | null;
  limit: number | null;
  out: string | null;
  notified: string | null;
  /** `s3://bucket/prefix/` or `file:///abs/dir/`, ending in `/`: notified.json, the report and the result are there. */
  store: string | null;
  /** Staging / Stripe test mode only: apply dearer moves from a report made without --notified. */
  allowUnnotified: boolean;
  /** Apply with a notified file from a send that didn't finish: only the subscriptions listed may move dearer. */
  allowIncompleteNotice: boolean;
};

const USAGE = "Usage: pro-pricing-cutover --mode dry-run --notice-at <ISO> [--include-annual] [--only sub_1,sub_2] (--store <s3://bucket/prefix/ | file:///dir/> | [--notified <notice notified file>] [--out <file>]) | --mode apply --notice-at <ISO> --plan-sha256 <the approved hash> [--include-annual] [--only ...] [--limit N] (--store <url> | --plan <dry-run report> [--notified <file>] [--out <file>]) [--allow-unnotified: staging / test mode only] [--allow-incomplete-notice]";

export const NOTIFIED_KEY = "notified.json";
export const reportKey = (sha256: string) => `report-${sha256}.json`;
/** The apply's result for one launch: its time without colons, so it is a file name too. */
export const resultKey = (launchedAt: Date) => `result-${launchedAt.toISOString().replace(/:/g, "-")}.json`;

export function parseCutoverArgs(argv: readonly string[]): CutoverArgs {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const parsed: Omit<CutoverArgs, "mode"> & { mode: CutoverMode | null } = {
    mode: null, noticeAt: new Date(Number.NaN), plan: null, planSha256: null, includeAnnual: false, only: null, limit: null, out: null, notified: null, store: null, allowUnnotified: false, allowIncompleteNotice: false,
  };
  let noticeGiven = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error(`${arg} needs a value\n${USAGE}`);
      return next;
    };
    if (arg === "--mode") {
      if (parsed.mode) throw new Error(`--mode is given twice\n${USAGE}`);
      const mode = value();
      if (mode !== "dry-run" && mode !== "apply") throw new Error(`--mode must be dry-run or apply, not ${mode}\n${USAGE}`);
      parsed.mode = mode;
    } else if (arg === "--apply") throw new Error(`--apply is now --mode apply (and a dry run is --mode dry-run)\n${USAGE}`);
    else if (arg === "--notice-at") {
      const text = value();
      parsed.noticeAt = new Date(text);
      // With its zone: a bare local time would move the 30-day line by the operator's offset.
      if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(text) || Number.isNaN(parsed.noticeAt.getTime())) {
        throw new Error("--notice-at must be an ISO timestamp with its zone, e.g. 2026-11-27T00:00:00Z");
      }
      noticeGiven = true;
    } else if (arg === "--plan") parsed.plan = value();
    else if (arg === "--plan-sha256") {
      parsed.planSha256 = value().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(parsed.planSha256)) throw new Error("--plan-sha256 must be the 64-character SHA-256 the dry run printed");
    }
    else if (arg === "--include-annual") parsed.includeAnnual = true;
    else if (arg === "--only") parsed.only = new Set(value().split(",").map((id) => id.trim()).filter(Boolean));
    else if (arg === "--limit") {
      parsed.limit = Number(value());
      if (!Number.isSafeInteger(parsed.limit) || parsed.limit < 1) throw new Error("--limit must be a whole number from 1");
    } else if (arg === "--out") parsed.out = value();
    else if (arg === "--notified") parsed.notified = value();
    else if (arg === "--store") parsed.store = parseCutoverStoreUrl(value()).url;
    else if (arg === "--allow-unnotified") parsed.allowUnnotified = true;
    else if (arg === "--allow-incomplete-notice") parsed.allowIncompleteNotice = true;
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  const { mode } = parsed;
  if (!mode) throw new Error(`--mode dry-run or --mode apply is required: nothing is assumed\n${USAGE}`);
  if (!noticeGiven) throw new Error(`--notice-at is required: no dearer price is charged before 30 days after the notice\n${USAGE}`);
  if (mode === "dry-run" && (parsed.plan || parsed.planSha256 || parsed.limit !== null)) throw new Error(`--plan, --plan-sha256 and --limit are for --mode apply\n${USAGE}`);
  if (parsed.store) {
    const local = [parsed.notified && "--notified", parsed.plan && "--plan", parsed.out && "--out"].filter(Boolean);
    if (local.length > 0) throw new Error(`${local.join(", ")} can't go with --store: the store holds notified.json, the report and the result\n${USAGE}`);
  }
  if (mode === "apply" && !parsed.store && !parsed.plan) throw new Error(`--mode apply needs --plan <dry-run report> (or --store): it moves only what was approved\n${USAGE}`);
  if (mode === "apply" && !parsed.planSha256) throw new Error(`--mode apply needs --plan-sha256: the hash of the report as approved, so no other report runs\n${USAGE}`);
  return { ...parsed, mode };
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type ApprovedPlan = { generatedAt: string; rows: CutoverReportRow[] };

export type NotifiedFile = { sha256: string; subscriptionIds: Set<string>; complete: boolean; location: string };

/** The notice's notified file, from the exact bytes hashed: the subscriptions it mailed, for the same notice time. */
export function readNotifiedFile(bytes: Buffer, path: string, noticeAt: Date): NotifiedFile {
  const file = JSON.parse(bytes.toString("utf8")) as { kind?: string; noticeAt?: string; complete?: unknown; subscriptions?: Array<{ stripeSubscriptionId?: unknown }> };
  if (file.kind !== "notice_notified" || !Array.isArray(file.subscriptions)) throw new Error(`${path} is not a notice notified file (pro-pricing-notice --notified-out)`);
  if (file.noticeAt !== noticeAt.toISOString()) throw new Error(`${path} is for the notice at ${file.noticeAt}, not --notice-at ${noticeAt.toISOString()}`);
  const subscriptionIds = new Set<string>();
  for (const entry of file.subscriptions) {
    if (typeof entry?.stripeSubscriptionId !== "string" || !entry.stripeSubscriptionId) throw new Error(`${path}: an entry has no stripeSubscriptionId`);
    subscriptionIds.add(entry.stripeSubscriptionId);
  }
  // Only `true` is complete: an older file (written before the send) has no field.
  return { sha256: sha256Hex(bytes), subscriptionIds, complete: file.complete === true, location: path };
}

/** An apply moves dearer rows only from a finished send, unless told to go on with the subscriptions listed so far. */
export function assertNoticeComplete(notified: { complete: boolean; location: string } | null, args: Pick<CutoverArgs, "allowIncompleteNotice">): void {
  if (notified && !notified.complete && !args.allowIncompleteNotice) {
    throw new Error(`${notified.location} is not complete: the notice send stopped before every email in its plan went out. Rerun the send until it says all are sent (it rewrites the file), or --allow-incomplete-notice to move dearer only the subscriptions listed`);
  }
}

/**
 * The approved dry-run report, from the exact bytes that were hashed (never
 * read twice): its SHA-256 must be the approved one, and it must have been made
 * for the same notice time, annual choice and notified file as this apply, by
 * a dry run whose permission probe found every call allowed. One made without
 * a notified file that would move a dearer subscription is refused unless
 * --allow-unnotified (staging / test mode only).
 */
export function readApprovedPlan(
  bytes: Buffer,
  args: Pick<CutoverArgs, "planSha256" | "noticeAt" | "includeAnnual"> & { plan: string | null; notifiedSha256: string | null; allowUnnotified?: boolean },
): ApprovedPlan {
  const actual = sha256Hex(bytes);
  if (actual !== args.planSha256) throw new Error(`${args.plan} has SHA-256 ${actual}, not the approved ${args.planSha256}: run only the report that was approved`);
  const plan = JSON.parse(bytes.toString("utf8")) as { kind?: string; generatedAt?: string; noticeAt?: string; includeAnnual?: boolean; notifiedSha256?: string | null; probe?: unknown; rows?: CutoverReportRow[] };
  if (plan.kind !== "dry_run" || !Array.isArray(plan.rows) || typeof plan.generatedAt !== "string") throw new Error(`${args.plan} is not a dry-run report`);
  if (plan.probe === undefined) throw new Error(`${args.plan} has no permission probe (made before the probe existed): make and approve a new dry run`);
  const notAllowed = probeNotAllowed(plan.probe);
  if (notAllowed.length > 0) throw new Error(`${args.plan}: its dry run found the Stripe key may not call ${notAllowed.join(", ")}; give the key those permissions, then make and approve a new dry run`);
  if (plan.noticeAt !== args.noticeAt.toISOString()) throw new Error(`${args.plan} was made with --notice-at ${plan.noticeAt}; apply with the same`);
  if (plan.includeAnnual !== args.includeAnnual) throw new Error(`${args.plan} was made ${plan.includeAnnual ? "with" : "without"} --include-annual; apply the same way`);
  // Older reports have no field: made without --notified.
  const approvedNotified = plan.notifiedSha256 ?? null;
  if (approvedNotified !== args.notifiedSha256) {
    throw new Error(approvedNotified
      ? `${args.plan} was made with --notified (SHA-256 ${approvedNotified}); apply with that same notified file${args.notifiedSha256 ? `, not ${args.notifiedSha256}` : ""}`
      : `${args.plan} was made without --notified; make and approve a new dry run with it`);
  }
  if (!approvedNotified && !args.allowUnnotified) {
    const dearer = plan.rows.filter((row) => row.decision.kind === "wait" || (row.decision.kind === "move" && row.decision.change === "up")).length;
    if (dearer > 0) {
      throw new Error(`${args.plan} was made without --notified and would move ${dearer} dearer subscription(s): no dearer move without a notice. Make and approve a new dry run with --notified <the notice's notified file> (--allow-unnotified is for staging / Stripe test mode only)`);
    }
  }
  return { generatedAt: plan.generatedAt, rows: plan.rows };
}

/** What a launch reads and writes besides its files: Stripe and the database, opened only after the launch line. */
export interface CutoverRuntime {
  stripe: Stripe;
  priceIds: Required<StripePriceIds>;
  readFacts(only: ReadonlySet<string> | null): Promise<CutoverSubscription[]>;
  apply(sub: CutoverSubscription, decision: CutoverApplyDecision, approvedAt: string): Promise<CutoverMoveOutcome>;
}

/** The world a launch runs in; `main` gives the real one, tests a fake. `stdout` and `stderr` take text as written. */
export interface CutoverIo {
  stdout(text: string): void;
  stderr(text: string): void;
  now(): Date;
  openStore(url: string): CutoverStore;
  readFile(path: string): Buffer;
  writeFile(path: string, text: string): void;
  /** Opens Stripe and the database, runs `work`, and closes them. */
  connect<T>(work: (runtime: CutoverRuntime) => Promise<T>): Promise<T>;
}

/** The first line of every launch: what it was asked, nothing read yet. Null fields when the arguments were refused. */
export function launchLine(args: CutoverArgs | null) {
  return {
    event: "launch",
    mode: args?.mode ?? null,
    limit: args?.limit ?? null,
    planSha256: args?.planSha256 ?? null,
    noticeAt: args?.noticeAt.toISOString() ?? null,
    includeAnnual: args?.includeAnnual ?? null,
    store: args?.store ?? null,
    /** How many subscriptions --only names (never which). */
    only: args?.only ? args.only.size : null,
    allowUnnotified: args?.allowUnnotified ?? null,
    allowIncompleteNotice: args?.allowIncompleteNotice ?? null,
  };
}

type DryRunState = { mode: "dry-run"; probe: CutoverProbe | null; notifiedSha256: string | null; rows: CutoverReportRow[] | null; reportSha256: string | null };
type ApplyState = { mode: "apply"; planSha256: string; results: CutoverRunResult[] };

const isOutcome = (result: CutoverRunResult): result is CutoverMoveOutcome => !("skipped" in result);

/** Moved subscriptions whose people changed between the count and the refresh: the quantity is not raised for them. */
function peopleChangedIds(results: readonly CutoverRunResult[]): string[] {
  return results.filter(isOutcome).filter((result) => result.priceChange === "moved" && result.peopleAfter !== null && result.peopleAfter !== result.quantity)
    .map((result) => result.stripeSubscriptionId);
}

/** The last line of every launch: counts only (the status the launcher returns), never an id. */
export function summaryLine(state: DryRunState | ApplyState | null, failed: boolean) {
  if (!state) return { event: "summary", mode: null, failed: 1 };
  if (state.mode === "dry-run") {
    const rows = state.rows ?? [];
    const summary = summarizeProPricingCutover(rows);
    return {
      event: "summary",
      mode: "dry-run",
      reportSha256: state.reportSha256,
      /** The notified file the report was made with, null without one: then dearer moves count as moves, and an apply of it refuses them. */
      notifiedSha256: state.notifiedSha256,
      subscriptions: rows.length,
      move: summary.move.down.count + summary.move.same.count + summary.move.up.count,
      held: summary.held.count,
      wait: summary.wait.count,
      /** Every manual row, not_notified ones included. */
      manual: Object.values(summary.manual).reduce((sum, count) => sum + (count ?? 0), 0),
      notNotified: summary.manual.not_notified ?? 0,
      finishRefund: rows.filter((row) => row.decision.kind === "finish_refund").length,
      done: summary.done,
      refunds: summary.refunds.count,
      refundTotalCents: summary.refunds.cents,
      nonUsd: summary.nonUsd.count,
      probeAllowed: state.probe ? probeNotAllowed(state.probe).length === 0 : null,
      failed: failed ? 1 : 0,
    };
  }
  const outcomes = state.results.filter(isOutcome);
  const refunded = outcomes.filter((result) => result.refund.status === "refunded" || result.refund.status === "credited" || result.refund.status === "refunded_and_credited");
  return {
    event: "summary",
    mode: "apply",
    planSha256: state.planSha256,
    changed: outcomes.filter((result) => result.priceChange === "moved").length,
    refunded: refunded.length,
    refundTotalCents: refunded.reduce((sum, result) => sum + (result.refund.status === "failed" ? 0 : result.refund.cents), 0),
    skipped: state.results.length - outcomes.length,
    failed: Math.max(failed ? 1 : 0, outcomes.filter((result) => result.error).length),
    peopleChanged: peopleChangedIds(state.results).length,
  };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/**
 * One launch, start to end: the launch line, the run, the summary line. Never
 * throws; the exit code says how it went (non-zero after any failure, with the
 * reason on stderr before the summary).
 */
export async function runCutoverLaunch(argv: readonly string[], io: CutoverIo): Promise<number> {
  const launchedAt = io.now();
  let args: CutoverArgs;
  try {
    args = parseCutoverArgs(argv);
  } catch (error) {
    io.stdout(line(launchLine(null)));
    io.stderr(`${cutoverErrorText(error)}\n`);
    io.stdout(line(summaryLine(null, true)));
    return 1;
  }
  io.stdout(line(launchLine(args)));
  const state: DryRunState | ApplyState = args.mode === "dry-run"
    ? { mode: "dry-run", probe: null, notifiedSha256: null, rows: null, reportSha256: null }
    : { mode: "apply", planSha256: args.planSha256!, results: [] };
  let code: number;
  try {
    const store = args.store ? io.openStore(args.store) : null;
    code = await io.connect((runtime) => (state.mode === "dry-run" ? dryRun(args, io, runtime, store, state) : apply(args, io, runtime, store, launchedAt, state)));
  } catch (error) {
    io.stderr(`${cutoverErrorText(error)}\n`);
    code = 1;
  }
  io.stdout(line(summaryLine(state, code !== 0)));
  return code;
}

/** Each probe answer as one line, as it comes. */
function probe(io: CutoverIo, stripe: Stripe): Promise<CutoverProbe> {
  return probeCutoverPermissions(stripe, (endpoint, answer) => io.stderr(`probe ${endpoint}: ${answer}\n`));
}

/** The notified file: `<store>notified.json` (optional there) or --notified. */
async function loadNotified(args: CutoverArgs, io: CutoverIo, store: CutoverStore | null): Promise<NotifiedFile | null> {
  if (store) {
    const location = `${store.url}${NOTIFIED_KEY}`;
    const bytes = await store.get(NOTIFIED_KEY);
    if (!bytes) {
      io.stderr(`no ${location}: running as without --notified\n`);
      return null;
    }
    return readNotifiedFile(bytes, location, args.noticeAt);
  }
  return args.notified ? readNotifiedFile(io.readFile(args.notified), args.notified, args.noticeAt) : null;
}

async function dryRun(args: CutoverArgs, io: CutoverIo, runtime: CutoverRuntime, store: CutoverStore | null, state: DryRunState): Promise<number> {
  const say = (text: string) => io.stderr(`${text}\n`);
  const prices = await readPersonPrices(runtime.stripe, runtime.priceIds);
  state.probe = await probe(io, runtime.stripe);
  const notified = await loadNotified(args, io, store);
  state.notifiedSha256 = notified?.sha256 ?? null;
  const facts = await runtime.readFacts(args.only);
  const now = io.now();
  const options = { now, noticeAt: args.noticeAt, includeAnnual: args.includeAnnual, notified: notified?.subscriptionIds ?? null };
  const rows: CutoverReportRow[] = facts.map((sub) => cutoverRow(sub, decideProPricingCutover(sub, prices, options)));
  state.rows = rows;
  const summary = summarizeProPricingCutover(rows);
  const report = { kind: "dry_run", generatedAt: now.toISOString(), noticeAt: args.noticeAt.toISOString(), includeAnnual: args.includeAnnual, notified: notified?.location ?? null, notifiedSha256: notified?.sha256 ?? null, probe: state.probe, prices, summary, rows };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const bytes = Buffer.from(text, "utf8");
  const sha256 = sha256Hex(bytes);
  if (store) {
    await store.put(reportKey(sha256), bytes);
    say(`report written to ${store.url}${reportKey(sha256)}`);
  } else if (args.out) io.writeFile(args.out, text);
  else io.stdout(text);
  state.reportSha256 = sha256;
  say(`dry run: ${rows.length} subscriptions; nothing changed. ${JSON.stringify(summary)}`);
  if (summary.nonUsd.count > 0) say(`not in USD (never moved; the owners decide): ${summary.nonUsd.count} ${JSON.stringify(summary.nonUsd.byCurrency)}`);
  if (notified && !notified.complete) say(`${notified.location} is not complete (the send didn't finish): an apply refuses it unless --allow-incomplete-notice`);
  if (notified) say(`dearer but not notified (not in the notified file, never moved; keep the old price until notified): ${rows.filter((row) => row.decision.kind === "manual" && row.decision.reason === "not_notified").length}; notified list ${notified.subscriptionIds.size}`);
  else if (rows.some((row) => row.decision.kind === "wait" || (row.decision.kind === "move" && row.decision.change === "up"))) {
    say("made without a notified file: fine for the notice day's dry run (the notice's input), but an apply of this report is refused while it moves dearer subscriptions");
  }
  if (summary.localCurrency.count > 0) say(`billed in USD but paid in a local currency (Adaptive Pricing; moved as usual): ${summary.localCurrency.count} ${JSON.stringify(summary.localCurrency.byCurrency)}`);
  const notAllowed = probeNotAllowed(state.probe);
  if (notAllowed.length > 0) say(`the Stripe key may not call ${notAllowed.join(", ")}: an apply of this report is refused; give the key those permissions and make a new dry run`);
  // What the approval names, and what --mode apply --plan-sha256 must be given.
  say(`report SHA-256: ${sha256}`);
  return 0;
}

async function apply(args: CutoverArgs, io: CutoverIo, runtime: CutoverRuntime, store: CutoverStore | null, launchedAt: Date, state: ApplyState): Promise<number> {
  const say = (text: string) => io.stderr(`${text}\n`);
  const planSha256 = state.planSha256;
  const prices = await readPersonPrices(runtime.stripe, runtime.priceIds);
  // Asked again here, before the first write: the key as it is now, not only as the dry run found it.
  const probed = await probe(io, runtime.stripe);
  if (io.now() < args.noticeAt) throw new Error("--mode apply before the notice went out: send the notice first");
  const notified = await loadNotified(args, io, store);
  assertNoticeComplete(notified, args);
  const planLocation = store ? `${store.url}${reportKey(planSha256)}` : args.plan!;
  const planBytes = store ? await store.get(reportKey(planSha256)) : io.readFile(args.plan!);
  if (!planBytes) throw new Error(`${planLocation} is not there: no report with the approved SHA-256 in the store`);
  const plan = readApprovedPlan(planBytes, { ...args, plan: planLocation, notifiedSha256: notified?.sha256 ?? null });
  const notAllowed = probeNotAllowed(probed);
  if (notAllowed.length > 0) throw new Error(`the Stripe key may not call ${notAllowed.join(", ")} now: nothing written; give the key those permissions and launch again`);

  const facts = await runtime.readFacts(args.only);
  const now = io.now();
  const options = { now, noticeAt: args.noticeAt, includeAnnual: args.includeAnnual, notified: notified?.subscriptionIds ?? null };
  const approved = new Map(plan.rows.map((row) => [row.stripeSubscriptionId, row]));
  const key = resultKey(launchedAt);
  const result = (stopped: string | null) => `${JSON.stringify({ kind: "apply", generatedAt: now.toISOString(), noticeAt: args.noticeAt.toISOString(), plan: planLocation, planSha256, notifiedSha256: notified?.sha256 ?? null, allowUnnotified: args.allowUnnotified, stopped, results: state.results }, null, 2)}\n`;
  // Written down after each one, to the same place: a run that dies still says what it did.
  const record = async (stopped: string | null, last: boolean) => {
    if (store) await store.put(key, Buffer.from(result(stopped), "utf8"));
    else if (args.out) io.writeFile(args.out, result(stopped));
    else if (last) io.stdout(result(stopped));
  };
  if (store) say(`result: ${store.url}${key} (rewritten after every subscription)`);
  const { applied, stopped } = await runApprovedCutover({
    facts,
    prices,
    options,
    approved,
    approvedAt: plan.generatedAt,
    limit: args.limit,
    apply: (sub, decision) => runtime.apply(sub, decision, plan.generatedAt),
    onResult: async (outcome) => {
      state.results.push(outcome);
      io.stdout(line({ event: "result", ...outcome }));
      await record(null, false);
    },
  });
  await record(stopped, true);
  const peopleChanged = peopleChangedIds(state.results);
  say(`applied ${applied}; ${stopped ? `STOPPED at ${stopped}` : "no failures"}`);
  const nonUsd = state.results.flatMap((outcome) => ("currency" in outcome && outcome.currency ? [`${outcome.stripeSubscriptionId} (${outcome.currency})`] : []));
  if (nonUsd.length > 0) say(`not in USD, skipped and left for a person: ${nonUsd.join(", ")}`);
  if (peopleChanged.length > 0) say(`people changed during the move (see peopleAfter): ${peopleChanged.join(", ")}`);
  return stopped ? 1 : 0;
}

async function main(): Promise<void> {
  process.exitCode = await runCutoverLaunch(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    now: () => new Date(),
    openStore: (url) => openCutoverStore(url),
    readFile: (path) => readFileSync(path),
    writeFile: (path, text) => writeFileSync(path, text),
    connect: async (work) => {
      if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
      // The same configuration the server runs with: refreshing a moved subscription's projection needs it.
      if (!isStripeConfigured()) throw new Error("Stripe billing is not configured here (STRIPE_BILLING_ENABLED and the Stripe env)");
      await initDatabase(process.env.DATABASE_URL, undefined, { log: () => {} });
      try {
        const { stripe, priceIds } = stripeForPricingCutover();
        return await work({
          stripe,
          priceIds,
          readFacts: (only) => readCutoverSubscriptions(getDb(), stripe, priceIds, only),
          apply: (sub, decision, approvedAt) => applyCutoverDecision(stripe, sub, decision, approvedAt),
        });
      } finally {
        await closeDatabase();
      }
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    // runCutoverLaunch never throws; this is for a failure outside it.
    console.error(cutoverErrorText(error));
    process.exit(1);
  });
}
