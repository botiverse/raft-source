#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Ops entry: send the one-time email telling people their account was
 * suspended for violating the Terms of Service (#triage:#814). Runbook:
 * docs/operations/tos-suspension-email.md.
 *
 * It is the step after the suspension, never part of sign-in: the suspension
 * itself (`users.retired_at` and a `retired_reason` starting with
 * `ops_suspended_tos`, docs/operations/account-suspension.md) is done first,
 * by ops. This script only mails; it changes nothing about the account.
 *
 * Each --user-id must be such a suspension: any other account (not found,
 * not retired, retired for another reason) is refused, and with --apply one
 * refused id stops the whole run before anything is sent.
 *
 * Dry-run (the default) prints, per person, what would happen (send, or skip
 * because it already went out) and the email's subject, writing and sending
 * nothing.
 *
 * --apply sends to each person not yet mailed, one at a time. Each send is
 * claimed first (a row in `account_suspension_emails`, inserted only if the
 * person has none, under the person's row lock, with the suspension checked
 * again), then sent with a provider idempotency key, then confirmed
 * (`sent_at`, the provider's id). So a rerun never mails anyone twice:
 *   - confirmed: skipped (`already_sent`);
 *   - claimed but never confirmed (the run stopped, or the provider's answer
 *     was lost): refused (`unconfirmed`) until someone checks the provider's
 *     log for that person and deletes the row only if nothing went out;
 *   - the provider refused the send with a 4xx: the claim is removed,
 *     nothing went out; any other failure (no answer, a 5xx) keeps it. Either
 *     way the run stops there (_FAILED).
 *
 * Usage (defaults to dry-run):
 *   DATABASE_URL=<replica url> pnpm --filter @botiverse/raft-server ops:notify-tos-suspension -- \
 *     --environment production --user-id <uuid> [--user-id <uuid> ...]
 *   DATABASE_URL=<primary url> RESEND_API_KEY=... pnpm --filter @botiverse/raft-server ops:notify-tos-suspension -- \
 *     --environment production --user-id <uuid> [...] --apply --approval-reference <Raft message link> --run-id <id>
 * In production a dry-run refuses a primary and --apply refuses a replica, and
 * --apply needs RESEND_API_KEY (without it the email would be printed, not
 * sent, and still recorded as sent).
 *
 * Output: [OPS_TOS_SUSPENSION_EMAIL_START]; one _PERSON line per id (outcome
 * would_send, already_sent, refused, sent); _FAILED when a send failed; then
 * _DONE (JSON). Exit 0 when every id was sent, would be sent or was already
 * sent; 2 when any was refused or a send failed.
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { and, eq, isNull, sql } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../src/db/index";
import { accountSuspensionEmails, users } from "../src/db/schema";
import { isOpsSuspendedTosRetiredReason } from "../src/services/accountSuspension";
import { ACCOUNT_SUSPENDED_TOS_EMAIL_COPY, EmailSendError, sendAccountSuspendedTosEmail } from "../src/services/emailService";
import { maskEmail } from "../src/services/secondFactor/signIn";

const TAG = "OPS_TOS_SUSPENSION_EMAIL";

export type RefusedReason = "not_found" | "not_suspended_tos" | "unconfirmed";

export type PersonOutcome =
  | { userId: string; outcome: "would_send" | "sent"; emailId?: string | null }
  | { userId: string; outcome: "already_sent"; sentAt: string }
  | { userId: string; outcome: "refused"; reason: RefusedReason }
  | { userId: string; outcome: "failed"; error: string };

export interface RunOptions {
  userIds: readonly string[];
  apply: boolean;
  runId: string | null;
  approvalReference: string | null;
  log: (line: string) => void;
  /** The send (the real account-email path unless a test stands in). */
  send?: (to: string, idempotencyKey: string) => Promise<string | null>;
}

/** The provider idempotency key: one per person, whatever run sends it. */
export function idempotencyKeyFor(userId: string): string {
  return `account-suspended-tos/${userId}`;
}

interface Person {
  userId: string;
  email: string;
  retiredReason: string;
}

type Checked = { kind: "send"; person: Person } | Extract<PersonOutcome, { outcome: "already_sent" | "refused" }>;

/** What a person's id comes to, from the database as it is now. Read-only. */
async function check(userId: string): Promise<Checked> {
  const [person] = await getDb().select({
    email: users.email, retiredAt: users.retiredAt, retiredReason: users.retiredReason,
  }).from(users).where(eq(users.id, userId));
  if (!person) return { userId, outcome: "refused", reason: "not_found" };
  if (!person.retiredAt || !isOpsSuspendedTosRetiredReason(person.retiredReason)) return { userId, outcome: "refused", reason: "not_suspended_tos" };
  const [record] = await getDb().select({ sentAt: accountSuspensionEmails.sentAt, claimedAt: accountSuspensionEmails.claimedAt })
    .from(accountSuspensionEmails).where(eq(accountSuspensionEmails.userId, userId));
  if (record?.sentAt) return { userId, outcome: "already_sent", sentAt: record.sentAt.toISOString() };
  if (record) return { userId, outcome: "refused", reason: "unconfirmed" };
  return { kind: "send", person: { userId, email: person.email, retiredReason: person.retiredReason! } };
}

function logPerson(log: RunOptions["log"], result: PersonOutcome, email?: string) {
  const detail = result.outcome === "already_sent" ? ` sent_at=${result.sentAt}`
    : result.outcome === "refused" ? ` reason=${result.reason}`
    : result.outcome === "sent" ? ` email_id=${result.emailId ?? "-"}`
    : result.outcome === "failed" ? ` error=${JSON.stringify(result.error)}` : "";
  log(`[${TAG}_PERSON] user=${result.userId} outcome=${result.outcome}${detail}${email ? ` email=${maskEmail(email)}` : ""}`);
}

/**
 * Claims the person's send under their row lock, with the suspension checked
 * again: false when the row is no longer a suspension or someone else claimed it.
 */
async function claim(person: Person, runId: string, approvalReference: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [current] = await tx.select({ retiredAt: users.retiredAt, retiredReason: users.retiredReason })
      .from(users).where(eq(users.id, person.userId)).for("update");
    if (!current?.retiredAt || !isOpsSuspendedTosRetiredReason(current.retiredReason)) return false;
    const inserted = await tx.insert(accountSuspensionEmails)
      .values({ userId: person.userId, retiredReason: current.retiredReason!, runId, approvalReference })
      .onConflictDoNothing()
      .returning({ userId: accountSuspensionEmails.userId });
    return inserted.length === 1;
  });
}

/**
 * The provider answered with a 4xx: the email was not accepted. Except 409:
 * the same idempotency key is already in flight, so a send may be going out;
 * it keeps the claim like a 5xx (Tenny, #triage:#814 msg 02cb832b).
 */
export function isDefiniteRefusal(err: unknown): boolean {
  return err instanceof EmailSendError && err.statusCode !== null && err.statusCode >= 400 && err.statusCode < 500
    && err.statusCode !== 409;
}

export async function run(options: RunOptions): Promise<PersonOutcome[]> {
  const { log } = options;
  const checked = [];
  for (const userId of options.userIds) checked.push(await check(userId));
  const results: PersonOutcome[] = [];
  for (const entry of checked) {
    if ("outcome" in entry) {
      results.push(entry);
      logPerson(log, entry);
    } else if (!options.apply) {
      const result: PersonOutcome = { userId: entry.person.userId, outcome: "would_send" };
      results.push(result);
      logPerson(log, result, entry.person.email);
    }
  }
  if (!options.apply) {
    log(`[${TAG}_EMAIL] subject=${JSON.stringify(ACCOUNT_SUSPENDED_TOS_EMAIL_COPY.subject)}`);
    return results;
  }
  if (results.some((result) => result.outcome === "refused")) {
    log(`[${TAG}_REFUSED] an id above is refused: nothing sent`);
    return results;
  }

  const { runId, approvalReference } = options;
  if (!runId || !approvalReference) throw new Error("--apply requires --run-id and --approval-reference");
  const send = options.send ?? sendAccountSuspendedTosEmail;
  for (const entry of checked) {
    if ("outcome" in entry) continue;
    const { person } = entry;
    if (!await claim(person, runId, approvalReference)) {
      // Unsuspended or claimed by another run since the check: say which, send nothing.
      const again = await check(person.userId);
      const result: PersonOutcome = "outcome" in again ? again : { userId: person.userId, outcome: "refused", reason: "unconfirmed" };
      results.push(result);
      logPerson(log, result);
      continue;
    }
    let emailId: string | null;
    try {
      emailId = await send(person.email, idempotencyKeyFor(person.userId));
    } catch (err) {
      // Only a definite refusal (the provider answered 4xx: a bad address,
      // a rate limit) means nothing went out, so the claim goes. No answer
      // (a reset or timeout comes back with no status), a 5xx or any other
      // failure may have sent it: the claim stays (`unconfirmed`).
      const refused = isDefiniteRefusal(err);
      if (refused) {
        await getDb().delete(accountSuspensionEmails)
          .where(and(eq(accountSuspensionEmails.userId, person.userId), isNull(accountSuspensionEmails.sentAt)));
      }
      const result: PersonOutcome = { userId: person.userId, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
      results.push(result);
      logPerson(log, result, person.email);
      log(`[${TAG}_FAILED] user=${person.userId} claim=${refused ? "removed (the provider refused it)" : "kept (it may have gone out: check the provider's log)"}; stopped`);
      return results;
    }
    await getDb().update(accountSuspensionEmails).set({ sentAt: sql`now()`, providerEmailId: emailId })
      .where(eq(accountSuspensionEmails.userId, person.userId));
    const result: PersonOutcome = { userId: person.userId, outcome: "sent", emailId };
    results.push(result);
    logPerson(log, result, person.email);
  }
  return results;
}

// CLI ------------------------------------------------------------------------

export type Environment = "local" | "staging" | "production";

export interface CliOptions {
  environment: Environment;
  userIds: string[];
  apply: boolean;
  approvalReference: string | null;
  runId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv: readonly string[]): CliOptions {
  let environment: string | null = null;
  const userIds: string[] = [];
  const options = { apply: false, approvalReference: null as string | null, runId: null as string | null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "--environment") environment = argv[++i] ?? "";
    else if (arg === "--user-id") {
      const id = argv[++i] ?? "";
      if (!UUID.test(id)) throw new Error(`--user-id ${JSON.stringify(id)} is not a user id (uuid)`);
      userIds.push(id.toLowerCase());
    } else if (arg === "--dry-run") options.apply = false;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--approval-reference") options.approvalReference = argv[++i] ?? "";
    else if (arg === "--run-id") options.runId = argv[++i] ?? "";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (environment !== "local" && environment !== "staging" && environment !== "production") {
    throw new Error("--environment must be local, staging or production");
  }
  if (userIds.length === 0) throw new Error("--user-id <uuid> is required (repeat it for more people)");
  if (new Set(userIds).size !== userIds.length) throw new Error("a --user-id is given twice");
  if (options.apply && !options.approvalReference?.trim()) throw new Error("--apply requires --approval-reference <the human approval message>");
  if (options.apply && !/^[A-Za-z0-9._:-]{1,100}$/.test(options.runId ?? "")) throw new Error("--apply requires --run-id <id> ([A-Za-z0-9._:-], at most 100)");
  if (!options.apply && (options.approvalReference !== null || options.runId !== null)) {
    throw new Error("--approval-reference and --run-id are only for --apply");
  }
  return { environment, userIds, ...options, approvalReference: options.approvalReference?.trim() ?? null };
}

/** Production dry-runs read a replica; --apply writes to the primary and must really send. */
export function checkEndpoint(environment: Environment, apply: boolean, inRecovery: boolean, hasEmail: boolean): string | null {
  if (environment !== "production") return null;
  if (!apply && !inRecovery) return "a production dry-run reads a replica: DATABASE_URL is a primary";
  if (apply && inRecovery) return "--apply writes to the primary: DATABASE_URL is a replica";
  if (apply && !hasEmail) return "a production --apply needs RESEND_API_KEY: without it the email is printed, not sent, and still recorded as sent";
  return null;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  await initDatabase(databaseUrl, undefined, { log: () => {} });
  try {
    const { rows: [endpoint] } = await getDb().execute<{ replica: boolean }>(sql`SELECT pg_is_in_recovery() AS replica`);
    const refusal = checkEndpoint(options.environment, options.apply, endpoint?.replica === true, Boolean(process.env.RESEND_API_KEY));
    if (refusal) throw new Error(refusal);
    const mode = options.apply ? "apply" : "dry-run";
    console.log(`[${TAG}_START] ${JSON.stringify({
      mode, environment: options.environment, replica: endpoint?.replica ?? null, userIds: options.userIds,
      approvalReference: options.approvalReference, runId: options.runId, startedAt: new Date().toISOString(),
    })}`);
    const results = await run({ ...options, log: (line) => console.log(line) });
    console.log(`[${TAG}_DONE] ${JSON.stringify({ mode, runId: options.runId, approvalReference: options.approvalReference, results })}`);
    if (!options.apply) console.log("dry-run; pass --apply --approval-reference <message> --run-id <id> to send");
    const ok = results.length === options.userIds.length
      && results.every((result) => result.outcome === "sent" || result.outcome === "would_send" || result.outcome === "already_sent");
    return ok ? 0 : 2;
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    process.exitCode = code;
  }, (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
