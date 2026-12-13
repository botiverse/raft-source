import assert from "node:assert/strict";
import Stripe from "stripe";
import { assertNoticeComplete, parseCutoverArgs, readApprovedPlan, readNotifiedFile, reportKey, resultKey, runCutoverLaunch, sha256Hex } from "./pro-pricing-cutover";
import type { CutoverIo } from "./pro-pricing-cutover";
import type { CutoverSubscription } from "../src/services/proPricingCutover";
import type { CutoverMoveOutcome, CutoverProbeEndpoint } from "../src/services/proPricingCutoverRun";
import type { CutoverStore } from "../src/services/proPricingCutoverStore";

// The command's guard rails (task #proj-commercial:#35): the mode always given,
// the notice date always given, and an apply only against an approved report.
const NOTICE = "2026-12-01T00:00:00+08:00";
const HASH = "a".repeat(64);
const ALLOWED = {
  "subscriptions.update": "allowed", "refunds.create": "allowed", "customers.createBalanceTransaction": "allowed",
  "invoices.list": "allowed", "refunds.list": "allowed", "paymentIntents.retrieve": "allowed", "charges.retrieve": "allowed", "customers.listBalanceTransactions": "allowed",
};
/** Every probe line of a launch whose key may make every call, in order. */
const ALL_ALLOWED_LINES = new RegExp(Object.keys(ALLOWED).map((endpoint) => `probe ${endpoint.replace(".", "\\.")}: allowed\\n`).join(""));

test("a dry run needs the mode and the notice date and changes nothing; its options are read as given", () => {
  const args = parseCutoverArgs(["--", "--mode", "dry-run", "--notice-at", "2026-11-27T00:00:00Z", "--include-annual", "--only", "sub_1, sub_2", "--out", "report.json"]);
  assert.equal(args.mode, "dry-run");
  assert.equal(args.noticeAt.toISOString(), "2026-11-27T00:00:00.000Z");
  assert.equal(args.includeAnnual, true);
  assert.deepEqual([...(args.only ?? [])], ["sub_1", "sub_2"]);
  assert.equal(args.out, "report.json");
  assert.equal(args.store, null);
});

test("an apply moves only what an approved dry run listed, a few at a time if asked", () => {
  const args = parseCutoverArgs(["--mode", "apply", "--notice-at", "2026-11-27T00:00:00Z", "--plan", "report.json", "--plan-sha256", HASH.toUpperCase(), "--limit", "3"]);
  assert.deepEqual([args.mode, args.plan, args.planSha256, args.limit], ["apply", "report.json", HASH, 3]);
});

test("the mode is never assumed: missing, unknown, twice, or the old --apply are refused", () => {
  const at = ["--notice-at", "2026-11-27T00:00:00Z"];
  assert.throws(() => parseCutoverArgs(at), /--mode dry-run or --mode apply is required: nothing is assumed/);
  assert.throws(() => parseCutoverArgs([]), /--mode dry-run or --mode apply is required/);
  assert.throws(() => parseCutoverArgs(["--mode", "dryrun", ...at]), /--mode must be dry-run or apply, not dryrun/);
  assert.throws(() => parseCutoverArgs(["--mode", "APPLY", ...at]), /--mode must be dry-run or apply/);
  assert.throws(() => parseCutoverArgs(["--mode", ...at]), /--mode needs a value/);
  assert.throws(() => parseCutoverArgs(["--mode", "dry-run", "--mode", "apply", ...at]), /--mode is given twice/);
  assert.throws(() => parseCutoverArgs([...at, "--apply", "--plan", "r.json", "--plan-sha256", HASH]), /--apply is now --mode apply/);
});

test("--limit, --plan and --plan-sha256 are refused in a dry run", () => {
  const dry = ["--mode", "dry-run", "--notice-at", "2026-11-27T00:00:00Z"];
  assert.throws(() => parseCutoverArgs([...dry, "--limit", "2"]), /--plan, --plan-sha256 and --limit are for --mode apply/);
  assert.throws(() => parseCutoverArgs([...dry, "--plan-sha256", HASH]), /are for --mode apply/);
  assert.throws(() => parseCutoverArgs([...dry, "--plan", "r.json"]), /are for --mode apply/);
});

test("--store names a directory-like S3 or file location, and takes the place of --notified, --plan and --out", () => {
  const dry = ["--mode", "dry-run", "--notice-at", NOTICE, "--include-annual"];
  assert.equal(parseCutoverArgs([...dry, "--store", "s3://raft-ops/cutover"]).store, "s3://raft-ops/cutover/");
  assert.equal(parseCutoverArgs([...dry, "--store", "s3://raft-ops/cutover/2026-12-14/"]).store, "s3://raft-ops/cutover/2026-12-14/");
  assert.equal(parseCutoverArgs([...dry, "--store", "file:///var/tmp/cutover"]).store, "file:///var/tmp/cutover/");
  for (const bad of ["https://raft-ops/cutover/", "s3://", "s3://Raft_Ops/x/", "s3://raft-ops//x/", "file://host/var/tmp/", "file:relative/dir", "/var/tmp/cutover"]) {
    assert.throws(() => parseCutoverArgs([...dry, "--store", bad]), /--store/, bad);
  }
  const store = ["--store", "s3://raft-ops/cutover/"];
  assert.throws(() => parseCutoverArgs([...dry, ...store, "--out", "report.json"]), /--out can't go with --store: the store holds notified.json, the report and the result/);
  assert.throws(() => parseCutoverArgs([...dry, ...store, "--notified", "notified.json"]), /--notified can't go with --store/);
  const apply = ["--mode", "apply", "--notice-at", NOTICE, "--include-annual", ...store];
  assert.throws(() => parseCutoverArgs([...apply, "--plan", "report.json", "--plan-sha256", HASH]), /--plan can't go with --store/);
  // With a store the report is found by its approved hash, which stays required.
  assert.deepEqual([parseCutoverArgs([...apply, "--plan-sha256", HASH, "--limit", "3"]).plan, parseCutoverArgs([...apply, "--plan-sha256", HASH]).planSha256], [null, HASH]);
  assert.throws(() => parseCutoverArgs(apply), /--mode apply needs --plan-sha256/);
});

test("the apply runs only the exact report that was approved, made for the same notice time and annual choice", () => {
  const report = Buffer.from(`${JSON.stringify({ kind: "dry_run", generatedAt: "2026-12-14T00:00:00.000Z", noticeAt: "2026-11-27T00:00:00.000Z", includeAnnual: false, probe: ALLOWED, rows: [] }, null, 2)}\n`);
  const args = { plan: "report.json", planSha256: sha256Hex(report), noticeAt: new Date("2026-11-27T00:00:00Z"), includeAnnual: false, notifiedSha256: null };
  assert.deepEqual(readApprovedPlan(report, args), { generatedAt: "2026-12-14T00:00:00.000Z", rows: [] });
  // One byte changed after approval is another report.
  const edited = Buffer.from(report.toString().replace('"rows": []', '"rows": [ ]'));
  assert.throws(() => readApprovedPlan(edited, args), /has SHA-256 [0-9a-f]{64}, not the approved/);
  assert.throws(() => readApprovedPlan(report, { ...args, noticeAt: new Date("2026-11-28T00:00:00Z") }), /made with --notice-at 2026-11-27T00:00:00.000Z/);
  assert.throws(() => readApprovedPlan(report, { ...args, includeAnnual: true }), /made without --include-annual/);
  const notReport = Buffer.from("{}");
  assert.throws(() => readApprovedPlan(notReport, { ...args, planSha256: sha256Hex(notReport) }), /is not a dry-run report/);
});

test("the apply refuses a report made before the permission probe, or whose probe found a write denied", () => {
  const body = { kind: "dry_run", generatedAt: "2026-12-14T00:00:00.000Z", noticeAt: "2026-11-27T00:00:00.000Z", includeAnnual: false, rows: [] };
  const args = (bytes: Buffer) => ({ plan: "report.json", planSha256: sha256Hex(bytes), noticeAt: new Date("2026-11-27T00:00:00Z"), includeAnnual: false, notifiedSha256: null });
  const without = Buffer.from(JSON.stringify(body));
  assert.throws(() => readApprovedPlan(without, args(without)), /report\.json has no permission probe \(made before the probe existed\): make and approve a new dry run/);
  const denied = Buffer.from(JSON.stringify({ ...body, probe: { ...ALLOWED, "refunds.create": "denied" } }));
  assert.throws(() => readApprovedPlan(denied, args(denied)), /its dry run found the Stripe key may not call refunds\.create/);
  const partial = Buffer.from(JSON.stringify({ ...body, probe: { "subscriptions.update": "allowed" } }));
  assert.throws(() => readApprovedPlan(partial, args(partial)), /may not call refunds\.create, customers\.createBalanceTransaction, invoices\.list, refunds\.list, paymentIntents\.retrieve, charges\.retrieve, customers\.listBalanceTransactions/);
});

test("missing or wrong guard rails are refused before anything is read", () => {
  const dry = ["--mode", "dry-run"];
  const apply = ["--mode", "apply", "--notice-at", "2026-11-27T00:00:00Z"];
  assert.throws(() => parseCutoverArgs(dry), /--notice-at is required/);
  assert.throws(() => parseCutoverArgs([...dry, "--notice-at", "next week"]), /ISO timestamp/);
  assert.throws(() => parseCutoverArgs([...dry, "--notice-at", "2026-11-27T00:00"]), /with its zone/, "a local time would shift the 30 days");
  assert.equal(parseCutoverArgs([...dry, "--notice-at", "2026-11-27T08:00:00+08:00"]).noticeAt.toISOString(), "2026-11-27T00:00:00.000Z");
  assert.throws(() => parseCutoverArgs(apply), /--mode apply needs --plan/);
  assert.throws(() => parseCutoverArgs([...apply, "--plan", "r.json"]), /--mode apply needs --plan-sha256/);
  assert.throws(() => parseCutoverArgs([...apply, "--plan", "r.json", "--plan-sha256", "abc"]), /64-character SHA-256/);
  assert.throws(() => parseCutoverArgs([...apply, "--plan", "r.json", "--plan-sha256", HASH, "--limit", "0"]), /--limit/);
  assert.throws(() => parseCutoverArgs([...dry, "--notice-at", "2026-11-27T00:00:00Z", "--force"]), /Unknown argument: --force/);
});

test("the notified file names the subscriptions the notice mailed; the apply takes only the notified file its report was made with", () => {
  const noticeAt = new Date("2026-11-30T16:00:00.000Z");
  const args0 = parseCutoverArgs(["--mode", "dry-run", "--notice-at", "2026-12-01T00:00:00+08:00", "--notified", "notified.json"]);
  assert.deepEqual([args0.notified, args0.allowUnnotified], ["notified.json", false]);
  assert.equal(parseCutoverArgs(["--mode", "dry-run", "--notice-at", "2026-12-01T00:00:00Z", "--allow-unnotified"]).allowUnnotified, true);
  const notified = Buffer.from(JSON.stringify({ kind: "notice_notified", noticeAt: noticeAt.toISOString(), planSha256: "d".repeat(64), subscriptions: [{ stripeSubscriptionId: "sub_1", serverId: "s1" }] }));
  const read = readNotifiedFile(notified, "notified.json", noticeAt);
  assert.deepEqual([read.sha256, [...read.subscriptionIds], read.location], [sha256Hex(notified), ["sub_1"], "notified.json"]);
  assert.throws(() => readNotifiedFile(notified, "notified.json", new Date("2026-11-26T16:00:00.000Z")), /is for the notice at 2026-11-30T16:00:00.000Z, not --notice-at 2026-11-26/);
  assert.throws(() => readNotifiedFile(Buffer.from('{"kind":"dry_run","rows":[]}'), "x.json", noticeAt), /not a notice notified file/);
  assert.throws(() => readNotifiedFile(Buffer.from(`{"kind":"notice_notified","noticeAt":"${noticeAt.toISOString()}","subscriptions":[{}]}`), "x.json", noticeAt), /no stripeSubscriptionId/);

  const body = { kind: "dry_run", generatedAt: "2026-12-14T00:00:00.000Z", noticeAt: noticeAt.toISOString(), includeAnnual: true, probe: ALLOWED, rows: [] };
  const withNotified = Buffer.from(JSON.stringify({ ...body, notified: "notified.json", notifiedSha256: read.sha256 }));
  const args = { plan: "report.json", planSha256: sha256Hex(withNotified), noticeAt, includeAnnual: true };
  assert.deepEqual(readApprovedPlan(withNotified, { ...args, notifiedSha256: read.sha256 }).rows, []);
  assert.throws(() => readApprovedPlan(withNotified, { ...args, notifiedSha256: "c".repeat(64) }), /made with --notified \(SHA-256 [0-9a-f]{64}\); apply with that same notified file, not c{64}/);
  assert.throws(() => readApprovedPlan(withNotified, { ...args, notifiedSha256: null }), /made with --notified/);
  const without = Buffer.from(JSON.stringify(body));
  assert.throws(() => readApprovedPlan(without, { ...args, planSha256: sha256Hex(without), notifiedSha256: read.sha256 }), /made without --notified; make and approve a new dry run with it/);
});

test("an apply is refused for a report made without --notified that would move a dearer subscription, unless --allow-unnotified (test mode)", () => {
  const noticeAt = new Date("2026-11-30T16:00:00.000Z");
  const move = (change: "down" | "same" | "up") => ({ kind: "move", change, proration: "none", refundCents: 0, itemId: "si", newPriceId: "p", newQuantity: 1, currentCents: 2000, newCents: 2000, held: false });
  const row = (decision: object) => ({ serverId: "s", stripeSubscriptionId: "sub", interval: "monthly", seatQuantity: 2, people: 1, renewsAt: null, billingCycleAnchor: null, currency: "usd", paidIn: null, decision });
  const report = (rows: object[]) => Buffer.from(JSON.stringify({ kind: "dry_run", generatedAt: "2026-12-14T00:00:00.000Z", noticeAt: noticeAt.toISOString(), includeAnnual: true, probe: ALLOWED, rows }));
  const args = (bytes: Buffer, allowUnnotified = false) => ({ plan: "report.json", planSha256: sha256Hex(bytes), noticeAt, includeAnnual: true, notifiedSha256: null, allowUnnotified });
  for (const dearer of [row(move("up")), row({ kind: "wait", renewsAt: "2026-12-20T00:00:00.000Z", currentCents: 2000, newCents: 4000 })]) {
    const bytes = report([row(move("down")), dearer]);
    assert.throws(() => readApprovedPlan(bytes, args(bytes)), /made without --notified and would move 1 dearer subscription\(s\): no dearer move without a notice/);
    assert.equal(readApprovedPlan(bytes, args(bytes, true)).rows.length, 2, "staging / test mode");
  }
  // Only cheaper and the same: nothing to tell, nothing refused.
  const cheap = report([row(move("down")), row(move("same")), row({ kind: "manual", reason: "past_due", reasons: ["past_due"] })]);
  assert.equal(readApprovedPlan(cheap, args(cheap)).rows.length, 3);
});

test("an apply refuses a notified file from a send that didn't finish, unless --allow-incomplete-notice", () => {
  const noticeAt = new Date("2026-11-30T16:00:00.000Z");
  const file = (complete: unknown) => Buffer.from(JSON.stringify({ kind: "notice_notified", noticeAt: noticeAt.toISOString(), complete, subscriptions: [{ stripeSubscriptionId: "sub_1" }] }));
  const args = parseCutoverArgs(["--mode", "dry-run", "--notice-at", "2026-12-01T00:00:00+08:00", "--notified", "notified.json"]);
  assert.equal(args.allowIncompleteNotice, false);
  assertNoticeComplete(readNotifiedFile(file(true), "notified.json", noticeAt), args);
  assert.throws(() => assertNoticeComplete(readNotifiedFile(file(false), "notified.json", noticeAt), args), /notified\.json is not complete: the notice send stopped/);
  // A file from before the send wrote it (no field) is not complete either.
  assert.throws(() => assertNoticeComplete(readNotifiedFile(file(undefined), "notified.json", noticeAt), args), /is not complete/);
  const allowed = parseCutoverArgs(["--mode", "dry-run", "--notice-at", "2026-12-01T00:00:00+08:00", "--notified", "notified.json", "--allow-incomplete-notice"]);
  assertNoticeComplete(readNotifiedFile(file(false), "notified.json", noticeAt), allowed);
  // No notified file: nothing to check here (readApprovedPlan refuses dearer moves then).
  assertNoticeComplete(null, args);
});

// A whole launch against an in-memory store, Stripe and database: what it prints
// first and last, what it keeps in the store, and what it refuses.
const STORE_URL = "s3://raft-ops/cutover/";
const DRY_AT = "2026-12-14T00:00:00.000Z";
const APPLY_AT = "2026-12-14T00:10:00.000Z";
const PRICE_IDS = { proSeatMonthly: "price_seat_m", proSeatAnnual: "price_seat_y", proPersonMonthly: "price_person_m", proPersonAnnual: "price_person_y" };
const PERSON_PRICES: Record<string, object> = {
  price_person_m: { active: true, currency: "usd", billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1 }, unit_amount: 2000, product: "prod_pro", tax_behavior: "exclusive" },
  price_person_y: { active: true, currency: "usd", billing_scheme: "per_unit", recurring: { interval: "year", interval_count: 1 }, unit_amount: 21120, product: "prod_pro", tax_behavior: "exclusive" },
  price_seat_m: { product: "prod_pro", tax_behavior: "exclusive" },
};
/** Stripe's message for a restricted key without a permission names part of the key: it must never be printed. */
const KEY_ECHO = "The provided key 'rk_live_51Hprobe...wxyz' does not have the required permissions for this endpoint";

function stripeThat(denied: readonly CutoverProbeEndpoint[] = [], pricesError: Error | null = null): Stripe {
  const answer = (endpoint: CutoverProbeEndpoint) => async () => {
    throw denied.includes(endpoint)
      ? new Stripe.errors.StripePermissionError({ type: "invalid_request_error", statusCode: 403, message: KEY_ECHO })
      : new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", statusCode: 404, message: "No such object" });
  };
  return {
    prices: { retrieve: async (id: string) => { if (pricesError) throw pricesError; return { id, ...PERSON_PRICES[id] }; } },
    subscriptions: { update: answer("subscriptions.update") },
    refunds: { create: answer("refunds.create"), list: answer("refunds.list") },
    customers: { createBalanceTransaction: answer("customers.createBalanceTransaction"), listBalanceTransactions: answer("customers.listBalanceTransactions") },
    invoices: { list: answer("invoices.list") },
    paymentIntents: { retrieve: answer("paymentIntents.retrieve") },
    charges: { retrieve: answer("charges.retrieve") },
  } as unknown as Stripe;
}

/** 3 monthly seats at $10: one person is cheaper ($20), two are dearer ($40). */
function monthly(id: string, people: number): CutoverSubscription {
  return {
    serverId: `server-${id}`, stripeSubscriptionId: id, unread: null, status: "active", cancelAtPeriodEnd: false, cancelAt: false, hasSchedule: false,
    pendingUpdate: false, paused: false, hasDiscount: false, hasTax: false, extraItems: false, currency: "usd", paidIn: null, billingSource: "subscription",
    itemId: `si_${id}`, priceId: "price_seat_m", pricing: "seat_v1", interval: "monthly", seatQuantity: 3, unitAmountCents: 1000, people,
    periodStart: new Date("2026-12-05T00:00:00Z"), periodEnd: new Date("2027-01-05T00:00:00Z"), billingCycleAnchor: new Date("2026-01-05T00:00:00Z"), marker: null, refundPendingCents: null,
  };
}
const FACTS = [monthly("sub_a", 1), monthly("sub_b", 1), monthly("sub_c", 2)];

function memoryStore(url = STORE_URL) {
  const objects = new Map<string, Buffer>();
  const puts: Array<{ key: string; json: { results?: unknown[]; stopped?: unknown } & Record<string, unknown> }> = [];
  const store: CutoverStore = {
    url,
    get: async (key) => objects.get(key) ?? null,
    put: async (key, bytes) => {
      objects.set(key, Buffer.from(bytes));
      puts.push({ key, json: JSON.parse(bytes.toString("utf8")) });
    },
  };
  return { store, objects, puts };
}

function notifiedFile(ids: string[], complete = true): Buffer {
  return Buffer.from(JSON.stringify({ kind: "notice_notified", noticeAt: new Date(NOTICE).toISOString(), complete, subscriptions: ids.map((stripeSubscriptionId) => ({ stripeSubscriptionId })) }));
}

async function launch(argv: string[], input: { at: string; store?: ReturnType<typeof memoryStore>; stripe?: Stripe; files?: Map<string, Buffer> }) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const applied: string[] = [];
  let connected = 0;
  let factsRead = 0;
  const files = input.files ?? new Map<string, Buffer>();
  const io: CutoverIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    now: () => new Date(input.at),
    openStore: (url) => {
      assert.equal(url, input.store?.store.url);
      return input.store!.store;
    },
    readFile: (path) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path}`);
      return bytes;
    },
    writeFile: (path, text) => { files.set(path, Buffer.from(text)); },
    connect: async (work) => {
      connected += 1;
      return work({
        stripe: input.stripe ?? stripeThat(),
        priceIds: PRICE_IDS,
        readFacts: async () => { factsRead += 1; return FACTS; },
        apply: async (sub): Promise<CutoverMoveOutcome> => {
          // Each earlier subscription's result is already in the store when the next one is moved.
          applied.push(sub.stripeSubscriptionId);
          return { stripeSubscriptionId: sub.stripeSubscriptionId, serverId: sub.serverId, priceChange: "moved", refund: { status: "none", cents: 0, refundIds: [], creditId: null }, nextInvoice: null, peopleAfter: 1, quantity: 1, error: null };
        },
      });
    },
  };
  const code = await runCutoverLaunch(argv, io);
  const lines = stdout.join("").split("\n").filter(Boolean);
  return { code, lines, first: JSON.parse(lines[0]), last: JSON.parse(lines.at(-1)!), summaryText: lines.at(-1)!, stderr: stderr.join(""), applied, connected, factsRead, files };
}

const DRY = ["--mode", "dry-run", "--notice-at", NOTICE, "--include-annual", "--store", STORE_URL];
const applyArgs = (sha: string, ...more: string[]) => ["--mode", "apply", "--notice-at", NOTICE, "--include-annual", "--store", STORE_URL, "--plan-sha256", sha, ...more];
const noIds = (text: string) => assert.ok(!/sub_|cus_|si_|server-/.test(text), `ids in ${text}`);

test("a dry run into a store: the launch line first, the probe, report-<sha256>.json hashed from its bytes, counts last", async () => {
  const memory = memoryStore();
  const run = await launch(DRY, { at: DRY_AT, store: memory });
  assert.equal(run.code, 0);
  assert.deepEqual(run.first, { event: "launch", mode: "dry-run", limit: null, planSha256: null, noticeAt: "2026-11-30T16:00:00.000Z", includeAnnual: true, store: STORE_URL, only: null, allowUnnotified: false, allowIncompleteNotice: false });
  // Only the two JSON lines: the report goes to the store, not the log.
  assert.equal(run.lines.length, 2);
  assert.equal(memory.puts.length, 1);
  const [{ key }] = memory.puts;
  const bytes = memory.objects.get(key)!;
  assert.equal(key, reportKey(sha256Hex(bytes)));
  const report = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual([report.kind, report.probe, report.notified, report.notifiedSha256], ["dry_run", ALLOWED, null, null]);
  assert.match(run.stderr, ALL_ALLOWED_LINES);
  assert.match(run.stderr, new RegExp(`no ${STORE_URL}notified\\.json: running as without --notified`));
  assert.match(run.stderr, new RegExp(`report SHA-256: ${sha256Hex(bytes)}`));
  assert.deepEqual(run.last, {
    event: "summary", mode: "dry-run", reportSha256: sha256Hex(bytes), notifiedSha256: null, subscriptions: 3, move: 3, held: 0, wait: 0, manual: 0, notNotified: 0,
    // The two cheaper monthly ones are refunded the rest of the month's difference (cindyz, 11-30).
    finishRefund: 0, done: 0, refunds: 2, refundTotalCents: 1420, nonUsd: 0, probeAllowed: true, failed: 0,
  });
  noIds(run.summaryText);
});

test("a dry run reads notified.json from the store and records its SHA-256; a dearer one not in it is not_notified", async () => {
  const memory = memoryStore();
  const notified = notifiedFile(["sub_a"]);
  memory.objects.set("notified.json", notified);
  const run = await launch(DRY, { at: DRY_AT, store: memory });
  const report = JSON.parse(memory.objects.get(memory.puts[0].key)!.toString("utf8"));
  assert.deepEqual([report.notified, report.notifiedSha256], [`${STORE_URL}notified.json`, sha256Hex(notified)]);
  // The approver sees from the status that a notified file was used, and which.
  assert.equal(run.last.notifiedSha256, sha256Hex(notified));
  assert.deepEqual([run.last.move, run.last.manual, run.last.notNotified], [2, 1, 1]);
});

test("an apply from a store reads report-<plan-sha256>.json, probes again, and rewrites result-<launch>.json after every subscription", async () => {
  const memory = memoryStore();
  memory.objects.set("notified.json", notifiedFile(["sub_a"]));
  const dry = await launch(DRY, { at: DRY_AT, store: memory });
  const run = await launch(applyArgs(dry.last.reportSha256), { at: APPLY_AT, store: memory });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual([run.first.event, run.first.mode, run.first.planSha256, run.first.limit], ["launch", "apply", dry.last.reportSha256, null]);
  assert.match(run.stderr, ALL_ALLOWED_LINES);
  assert.deepEqual(run.applied, ["sub_a", "sub_b"]);
  // One result line per subscription it came to, ids allowed there (private logs).
  const results = run.lines.slice(1, -1).map((text) => JSON.parse(text));
  assert.deepEqual(results.map((result) => [result.event, result.stripeSubscriptionId, result.priceChange ?? "skipped"]), [["result", "sub_a", "moved"], ["result", "sub_b", "moved"], ["result", "sub_c", "skipped"]]);
  const written = memory.puts.slice(1);
  assert.deepEqual(written.map((put) => put.key), Array(4).fill(resultKey(new Date(APPLY_AT))));
  assert.equal(resultKey(new Date(APPLY_AT)), "result-2026-12-14T00-10-00.000Z.json");
  assert.deepEqual(written.map((put) => [put.json.results?.length, put.json.stopped]), [[1, null], [2, null], [3, null], [3, null]]);
  assert.equal(written[0].json.plan, `${STORE_URL}${reportKey(dry.last.reportSha256)}`);
  assert.deepEqual(run.last, { event: "summary", mode: "apply", planSha256: dry.last.reportSha256, changed: 2, refunded: 0, refundTotalCents: 0, skipped: 1, failed: 0, peopleChanged: 0 });
  noIds(run.summaryText);
  // --limit: only as many moves.
  const few = await launch(applyArgs(dry.last.reportSha256, "--limit", "1"), { at: "2026-12-14T00:20:00.000Z", store: memory });
  assert.deepEqual([few.applied, few.first.limit, few.last.changed], [["sub_a"], 1, 1]);
});

test("an apply refuses a report that isn't in the store, one whose bytes aren't the hash, and a notified.json changed since the dry run", async () => {
  const memory = memoryStore();
  memory.objects.set("notified.json", notifiedFile(["sub_a", "sub_c"]));
  const dry = await launch(DRY, { at: DRY_AT, store: memory });
  const sha = dry.last.reportSha256 as string;
  const putsBefore = memory.puts.length;
  const refused = async (setup: () => void, planSha: string, said: RegExp) => {
    const snapshot = new Map(memory.objects);
    setup();
    const run = await launch(applyArgs(planSha), { at: APPLY_AT, store: memory });
    memory.objects.clear();
    for (const [key, value] of snapshot) memory.objects.set(key, value);
    assert.equal(run.code, 1);
    assert.match(run.stderr, said);
    assert.deepEqual([run.applied, run.factsRead], [[], 0], "nothing read or moved");
    assert.equal(run.first.event, "launch");
    assert.deepEqual([run.last.event, run.last.failed, run.last.changed], ["summary", 1, 0]);
    noIds(run.summaryText);
  };
  await refused(() => {}, "f".repeat(64), new RegExp(`${STORE_URL}report-f{64}\\.json is not there: no report with the approved SHA-256 in the store`));
  await refused(() => memory.objects.set(reportKey(sha), Buffer.from(memory.objects.get(reportKey(sha))!.toString("utf8").replace('"kind": "dry_run"', '"kind":  "dry_run"'))), sha, /has SHA-256 [0-9a-f]{64}, not the approved/);
  await refused(() => memory.objects.set("notified.json", notifiedFile(["sub_a"])), sha, /was made with --notified \(SHA-256 [0-9a-f]{64}\); apply with that same notified file, not [0-9a-f]{64}/);
  await refused(() => memory.objects.delete("notified.json"), sha, /was made with --notified/);
  assert.equal(memory.puts.length, putsBefore, "no result written");
});

test("the probe: an apply refuses a report whose dry run found a write denied, and refuses when the key is denied now", async () => {
  const memory = memoryStore();
  memory.objects.set("notified.json", notifiedFile(["sub_c"]));
  // The dry run still reports, and says the key can't.
  const deniedDry = await launch(DRY, { at: DRY_AT, store: memory, stripe: stripeThat(["refunds.create"]) });
  assert.equal(deniedDry.code, 0);
  assert.match(deniedDry.stderr, /probe refunds\.create: denied\n/);
  assert.match(deniedDry.stderr, /the Stripe key may not call refunds\.create: an apply of this report is refused/);
  assert.equal(deniedDry.last.probeAllowed, false);
  assert.deepEqual(JSON.parse(memory.objects.get(reportKey(deniedDry.last.reportSha256))!.toString("utf8")).probe, { ...ALLOWED, "refunds.create": "denied" });
  assert.ok(!deniedDry.stderr.includes("rk_live"), "Stripe's message is never printed");
  const fromDenied = await launch(applyArgs(deniedDry.last.reportSha256), { at: APPLY_AT, store: memory });
  assert.equal(fromDenied.code, 1);
  assert.match(fromDenied.stderr, /its dry run found the Stripe key may not call refunds\.create/);
  assert.deepEqual(fromDenied.applied, []);

  // A report made when every write was allowed, applied with a key that can't now: refused before reading or moving anything.
  const dry = await launch(DRY, { at: DRY_AT, store: memory });
  const deniedNow = await launch(applyArgs(dry.last.reportSha256), { at: APPLY_AT, store: memory, stripe: stripeThat(["subscriptions.update", "customers.createBalanceTransaction"]) });
  assert.equal(deniedNow.code, 1);
  assert.match(deniedNow.stderr, /the Stripe key may not call subscriptions\.update, customers\.createBalanceTransaction now: nothing written/);
  assert.deepEqual([deniedNow.applied, deniedNow.factsRead, deniedNow.last.failed], [[], 0, 1]);
  assert.ok(!deniedNow.stderr.includes("rk_live"));

  // A report from before the probe.
  const old = Buffer.from(`${JSON.stringify({ kind: "dry_run", generatedAt: DRY_AT, noticeAt: new Date(NOTICE).toISOString(), includeAnnual: true, notifiedSha256: sha256Hex(memory.objects.get("notified.json")!), rows: [] }, null, 2)}\n`);
  memory.objects.set(reportKey(sha256Hex(old)), old);
  const fromOld = await launch(applyArgs(sha256Hex(old)), { at: APPLY_AT, store: memory });
  assert.equal(fromOld.code, 1);
  assert.match(fromOld.stderr, /has no permission probe/);
});

test("refused arguments still print a launch line first and a summary last, and open nothing", async () => {
  const run = await launch(["--apply", "--notice-at", NOTICE], { at: DRY_AT });
  assert.equal(run.code, 1);
  assert.equal(run.lines.length, 2);
  assert.deepEqual([run.first.event, run.first.mode, run.last.event, run.last.failed], ["launch", null, "summary", 1]);
  assert.match(run.stderr, /--apply is now --mode apply/);
  assert.equal(run.connected, 0);
});

test("a Stripe error that stops a launch is printed as its type, code and status, never its message", async () => {
  const denied = new Stripe.errors.StripePermissionError({ type: "invalid_request_error", statusCode: 403, message: KEY_ECHO });
  const run = await launch(DRY, { at: DRY_AT, store: memoryStore(), stripe: stripeThat([], denied) });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Stripe StripePermissionError \(type invalid_request_error, code none, status 403\)/);
  assert.ok(!run.stderr.includes("rk_live") && !run.lines.join("\n").includes("rk_live"));
  assert.deepEqual([run.last.mode, run.last.failed, run.last.reportSha256, run.last.probeAllowed], ["dry-run", 1, null, null]);
});

test("without --store the local files work as before: --out for the report, --plan and --notified for the apply", async () => {
  const files = new Map<string, Buffer>([["notified.json", notifiedFile(["sub_c"])]]);
  const dry = await launch(["--mode", "dry-run", "--notice-at", NOTICE, "--include-annual", "--notified", "notified.json", "--out", "report.json"], { at: DRY_AT, files });
  assert.equal(dry.code, 0);
  assert.equal(dry.last.reportSha256, sha256Hex(files.get("report.json")!));
  assert.equal(dry.first.store, null);
  const run = await launch(["--mode", "apply", "--notice-at", NOTICE, "--include-annual", "--notified", "notified.json", "--plan", "report.json", "--plan-sha256", dry.last.reportSha256, "--out", "result.json"], { at: APPLY_AT, files });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.applied, ["sub_a", "sub_b", "sub_c"]);
  const result = JSON.parse(files.get("result.json")!.toString("utf8"));
  assert.deepEqual([result.kind, result.plan, result.results.length], ["apply", "report.json", 3]);
  assert.equal(run.last.changed, 3);
});
