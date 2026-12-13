/**
 * Computer pairings (design "one-click Computer login" §11 B, Tenny's
 * conditions 937c6726; contract docs/contracts/computer-pairing.md).
 *
 * The Add Computer window a person has open creates a pairing for one server;
 * its raw id goes into the copied setup command (`--pair <id>`). The Computer
 * runs its normal device authorization and sends the id with it; the server
 * links that one authorization to the pairing, so the window can show it and
 * approve it without a code. The id only routes: it grants nothing.
 *
 * - The raw id (32 random bytes, base64url) is returned once by create and
 *   never stored or logged: rows, traces and events carry the row id
 *   (`pairingRef`) or a prefix of the id's sha256.
 * - One machine per pairing: the first authorization that brings a live
 *   pairing's id links (compare-and-swap); a second one voids the pairing
 *   (`conflict`), and neither is approvable through it. Both stay ordinary
 *   device authorizations: their user codes still work on the device page.
 * - Only the sign-in that created it (same person, same session family) may
 *   read, renew, cancel or approve through it; revoking that sign-in voids it
 *   (sessionService.denyLoginCodesApprovedBy).
 * - Approving through it approves the authorization the server linked, never
 *   an id from the window, through approveDeviceAuthorization (ticket, pick of
 *   the pairing's server re-checked, step-up in the route), claiming the
 *   pairing in the same transaction.
 * - A bad pairing never fails the Computer's authorize: it proceeds as a
 *   normal device authorization, traced.
 * - #171: when the command runs on a machine already attached to the
 *   pairing's server, `raft-computer setup` starts no authorization; it
 *   reports "already attached" with its own Computer key instead
 *   (reportComputerPairingAlreadyAttached). The machine is the key's, never
 *   the request's; it must belong to the pairing's server. That ends the
 *   pairing (`already_attached`): it grants or approves nothing. It counts as
 *   a use of the id: a report on a pairing another request or machine used,
 *   or a request on a reported one, voids it as a conflict.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, count, eq, gt, isNotNull, isNull, ne, or } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { computerPairings, deviceAuthorizations, machines, servers, type ComputerPairingVoidReason, type DeviceLoginGrantKind } from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { attachableServer } from "./deviceLoginGrantChoices";

/** How long a pairing lives without the window renewing it. */
export const COMPUTER_PAIRING_TTL_MS = 10 * 60_000;
/** Live pairings one person may hold at once (one per open Add Computer window). */
export const MAX_ACTIVE_COMPUTER_PAIRINGS = 5;
/**
 * The longest a pairing can live, however often the window renews it (Tenny,
 * #proj-raft-computer:e269d2cc 9ee59a28): a leaked command's pairing has an
 * upper bound even while the window stays open.
 */
export const COMPUTER_PAIRING_MAX_LIFETIME_MS = 60 * 60_000;
/**
 * The first Computer version whose `raft-computer setup` takes `--pair`
 * (#15620). Add Computer's one-paste command installs the newest Computer on
 * its channel and hands `--pair` to it; an older Computer rejects the flag, so
 * the server makes a pairing only once the channel serves this version or
 * later (Tenny, #proj-raft-computer:e269d2cc 763d2d64). A release, not a
 * prerelease: alpha's `1.25.8-staging.*` builds predate #15620 too, and SemVer
 * orders them below 1.25.8 (staging's command carries no `--pair` anyway).
 * The one place this number lives: the Computer release checklist checks the
 * release contains #15620 and, if it doesn't, moves this to the first that does.
 * This holds because the window's one-paste command pins no version, so the
 * channel's newest is what gets installed; if that command ever gains a
 * version pin, check the pinned version here instead (Tenny d82e690e).
 */
export const COMPUTER_PAIRING_MIN_COMPUTER_VERSION = "1.25.8";

const PAIRING_ID_BYTES = 32;
const PAIRING_ID_RE = /^[A-Za-z0-9_-]{43}$/;
const SERVER_SLUG_MAX_LENGTH = 200;

/** The grant kinds a pairing can carry: what `raft-computer setup` / `attach` ask for. */
const PAIRABLE_GRANT_KINDS: ReadonlySet<DeviceLoginGrantKind> = new Set(["computer_attach", "computer_migrate"]);

/** How a raw pairing id is stored: sha256, hex. */
export function hashComputerPairingId(rawPairingId: string): string {
  return createHash("sha256").update(rawPairingId).digest("hex");
}

/** What a trace may carry about a pairing that has no row to name: 12 hex chars of the id's hash. */
function hashPrefix(pairingHash: string): string {
  return pairingHash.slice(0, 12);
}

function parsePairingId(raw: unknown): string | null {
  return typeof raw === "string" && PAIRING_ID_RE.test(raw) ? raw : null;
}

export type ComputerPairingState = "waiting" | "requested" | "conflict" | "voided" | "expired" | "approved" | "denied" | "already_attached";

type PairingRow = typeof computerPairings.$inferSelect;
type LinkedAuthorization = { status: string; expiresAt: Date };

/**
 * The pairing's state, from its row and the authorization it linked. A linked
 * authorization resolved anywhere (through the pairing, or its user code on the
 * device page) ends the pairing with it.
 */
export function computerPairingState(row: Pick<PairingRow, "voidedAt" | "voidReason" | "expiresAt" | "alreadyAttachedAt">, linked: LinkedAuthorization | null, now: Date): ComputerPairingState {
  if (row.voidedAt) return row.voidReason === "conflict" ? "conflict" : "voided";
  // Reported by a machine already attached (#171): ended, whatever the time.
  if (row.alreadyAttachedAt) return "already_attached";
  if (linked) {
    if (linked.status === "approved" || linked.status === "consumed") return "approved";
    if (linked.status === "denied") return "denied";
    if (linked.status !== "pending" || linked.expiresAt <= now) return "expired";
  }
  if (row.expiresAt <= now) return "expired";
  return linked ? "requested" : "waiting";
}

export type CreateComputerPairingResult =
  | { ok: true; pairingId: string; pairingRef: string; expiresAt: Date }
  | { ok: false; error: "server_not_allowed" | "too_many_pairings" };

/**
 * Create, for a server the person may add Computers to (the same rule as the
 * device approval's server pick, attachableServer). At most
 * MAX_ACTIVE_COMPUTER_PAIRINGS live at once per person.
 */
export async function createComputerPairing(input: { userId: string; serverId: string; sessionFamilyId: string }, now = new Date()): Promise<CreateComputerPairingResult> {
  if (!await attachableServer(input.userId, input.serverId)) return { ok: false, error: "server_not_allowed" };
  const db = getDb();
  const [active] = await db.select({ n: count() }).from(computerPairings).where(and(
    eq(computerPairings.userId, input.userId),
    gt(computerPairings.expiresAt, now),
    isNull(computerPairings.voidedAt),
    isNull(computerPairings.consumedAt),
    isNull(computerPairings.alreadyAttachedAt),
  ));
  if ((active?.n ?? 0) >= MAX_ACTIVE_COMPUTER_PAIRINGS) return { ok: false, error: "too_many_pairings" };
  const pairingId = randomBytes(PAIRING_ID_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + COMPUTER_PAIRING_TTL_MS);
  const [row] = await db.insert(computerPairings).values({
    pairingHash: hashComputerPairingId(pairingId),
    userId: input.userId,
    serverId: input.serverId,
    sessionFamilyId: input.sessionFamilyId,
    createdAt: now,
    expiresAt,
  }).returning({ id: computerPairings.id });
  addTraceEvent("computer_pairing.created", { pairing_ref: row!.id, server_id: input.serverId, user_id: input.userId });
  return { ok: true, pairingId, pairingRef: row!.id, expiresAt };
}

/** The caller's sign-in, as every route but authorize names it. */
export interface PairingOwner {
  userId: string;
  sessionFamilyId: string;
}

export interface OwnComputerPairing {
  row: PairingRow;
  state: ComputerPairingState;
}

/**
 * The pairing, only for the sign-in that created it (same person, same
 * session family); null for anything else, a malformed id included, so another
 * session or person can't tell it exists.
 */
export async function findOwnComputerPairing(rawPairingId: unknown, owner: PairingOwner, now = new Date()): Promise<OwnComputerPairing | null> {
  const pairingId = parsePairingId(rawPairingId);
  if (!pairingId) return null;
  const [found] = await getDb()
    .select({ row: computerPairings, linkedStatus: deviceAuthorizations.status, linkedExpiresAt: deviceAuthorizations.expiresAt })
    .from(computerPairings)
    .leftJoin(deviceAuthorizations, eq(deviceAuthorizations.id, computerPairings.linkedDeviceAuthorizationId))
    .where(and(
      eq(computerPairings.pairingHash, hashComputerPairingId(pairingId)),
      eq(computerPairings.userId, owner.userId),
      eq(computerPairings.sessionFamilyId, owner.sessionFamilyId),
    ));
  if (!found) return null;
  const linked = found.linkedStatus && found.linkedExpiresAt ? { status: found.linkedStatus, expiresAt: found.linkedExpiresAt } : null;
  return { row: found.row, state: computerPairingState(found.row, linked, now) };
}

/** Renew while the window is open: only a waiting or requested pairing. Null when it can't be. */
export async function renewComputerPairing(pairing: OwnComputerPairing, now = new Date()): Promise<Date | null> {
  if (pairing.state !== "waiting" && pairing.state !== "requested") return null;
  const lifetimeEndsAt = pairing.row.createdAt.getTime() + COMPUTER_PAIRING_MAX_LIFETIME_MS;
  if (lifetimeEndsAt <= now.getTime()) return null;
  const expiresAt = new Date(Math.min(now.getTime() + COMPUTER_PAIRING_TTL_MS, lifetimeEndsAt));
  const [renewed] = await getDb().update(computerPairings).set({ expiresAt }).where(and(
    eq(computerPairings.id, pairing.row.id),
    gt(computerPairings.expiresAt, now),
    isNull(computerPairings.voidedAt),
    isNull(computerPairings.consumedAt),
    isNull(computerPairings.alreadyAttachedAt),
  )).returning({ id: computerPairings.id });
  return renewed ? expiresAt : null;
}

/** The window closed: void it (idempotent; a pairing already ended stays as it ended). */
export async function cancelComputerPairing(pairing: OwnComputerPairing, now = new Date()): Promise<void> {
  const [voided] = await getDb().update(computerPairings).set({ voidedAt: now, voidReason: "cancelled" }).where(and(
    eq(computerPairings.id, pairing.row.id),
    isNull(computerPairings.voidedAt),
    isNull(computerPairings.consumedAt),
    isNull(computerPairings.alreadyAttachedAt),
  )).returning({ id: computerPairings.id });
  if (voided) addTraceEvent("computer_pairing.voided", { pairing_ref: pairing.row.id, reason: "cancelled" satisfies ComputerPairingVoidReason });
}

/**
 * The approval's claim (approveDeviceAuthorization's `claim`, in its
 * transaction): consumes the pairing only while it is live, linked to this
 * authorization, and not in conflict. A second request's void takes the same
 * row, so exactly one of them wins.
 */
export function claimComputerPairing(pairingRef: string, linkedAuthorizationId: string, now = new Date()): (tx: DatabaseExecutor) => Promise<boolean> {
  return async (tx) => {
    const [claimed] = await tx.update(computerPairings).set({ consumedAt: now }).where(and(
      eq(computerPairings.id, pairingRef),
      eq(computerPairings.linkedDeviceAuthorizationId, linkedAuthorizationId),
      gt(computerPairings.expiresAt, now),
      isNull(computerPairings.voidedAt),
      isNull(computerPairings.conflictAt),
      isNull(computerPairings.consumedAt),
      isNull(computerPairings.alreadyAttachedAt),
    )).returning({ id: computerPairings.id });
    return Boolean(claimed);
  };
}

/** What authorize did with a pairing id it was sent. */
export type ComputerPairingLinkOutcome =
  | { outcome: "linked"; pairingRef: string; userId: string }
  | { outcome: "conflict"; pairingRef: string; userId: string }
  | { outcome: "ignored" };

type IgnoredReason = "malformed" | "not_pairable" | "server_unnamed" | "unknown" | "server_mismatch" | "not_live";

function ignored(reason: IgnoredReason, attrs: Record<string, string> = {}): ComputerPairingLinkOutcome {
  addTraceEvent("computer_pairing.ignored", { reason, ...attrs });
  return { outcome: "ignored" };
}

/**
 * authorize's optional `pairingId` (with `serverSlug`, the server the Computer
 * was told to join), after the device authorization was written. Links it to
 * a live pairing for that same server, or voids the pairing when one is linked
 * already. Anything else (no grant a pairing carries, a loopback request, an
 * unknown, ended or other server's pairing) leaves the authorization as it is:
 * never an error for the Computer.
 */
export async function linkComputerPairing(input: {
  rawPairingId: unknown;
  serverSlug: unknown;
  authorizationId: string;
  grantKind: DeviceLoginGrantKind | null;
  grantId: string | null;
}, now = new Date()): Promise<ComputerPairingLinkOutcome> {
  const pairingId = parsePairingId(input.rawPairingId);
  if (!pairingId) return ignored("malformed");
  const pairingHash = hashComputerPairingId(pairingId);
  const hashAttrs = { pairing_hash_prefix: hashPrefix(pairingHash) };
  if (!input.grantKind || !PAIRABLE_GRANT_KINDS.has(input.grantKind)) return ignored("not_pairable", hashAttrs);
  const slug = typeof input.serverSlug === "string" ? input.serverSlug.trim().replace(/^\//, "") : "";
  if (!slug || slug.length > SERVER_SLUG_MAX_LENGTH) return ignored("server_unnamed", hashAttrs);
  const db = getDb();
  const [pairing] = await db
    .select({ id: computerPairings.id, userId: computerPairings.userId, serverSlug: servers.slug })
    .from(computerPairings)
    .innerJoin(servers, and(eq(servers.id, computerPairings.serverId), isNull(servers.deletedAt)))
    .where(eq(computerPairings.pairingHash, pairingHash));
  if (!pairing) return ignored("unknown", hashAttrs);
  const refAttrs = { pairing_ref: pairing.id, ...(input.grantId ? { grant_id: input.grantId } : {}) };
  if (pairing.serverSlug !== slug) return ignored("server_mismatch", refAttrs);
  const live = and(
    eq(computerPairings.id, pairing.id),
    gt(computerPairings.expiresAt, now),
    isNull(computerPairings.voidedAt),
    isNull(computerPairings.consumedAt),
  );
  // First request: link it (CAS on an unlinked, live pairing).
  const [linked] = await db.update(computerPairings)
    .set({ linkedDeviceAuthorizationId: input.authorizationId })
    .where(and(live, isNull(computerPairings.linkedDeviceAuthorizationId), isNull(computerPairings.alreadyAttachedAt)))
    .returning({ id: computerPairings.id });
  if (linked) {
    addTraceEvent("computer_pairing.linked", refAttrs);
    return { outcome: "linked", pairingRef: pairing.id, userId: pairing.userId };
  }
  // Any later request while it is still live, or after an attached machine
  // reported it (#171): the id was seen by another machine too. Void it;
  // neither request is approvable through it.
  const [conflicted] = await db.update(computerPairings)
    .set({ conflictAt: now, voidedAt: now, voidReason: "conflict" })
    .where(and(live, or(
      and(isNotNull(computerPairings.linkedDeviceAuthorizationId), ne(computerPairings.linkedDeviceAuthorizationId, input.authorizationId)),
      isNotNull(computerPairings.alreadyAttachedAt),
    )))
    .returning({ id: computerPairings.id });
  if (conflicted) {
    addTraceEvent("computer_pairing.voided", { ...refAttrs, reason: "conflict" satisfies ComputerPairingVoidReason });
    return { outcome: "conflict", pairingRef: pairing.id, userId: pairing.userId };
  }
  return ignored("not_live", refAttrs);
}

/** What an attached Computer's "already attached" report did (#171). */
export type ComputerPairingAlreadyAttachedOutcome =
  | { outcome: "recorded"; pairingRef: string; userId: string }
  /** The same machine had already reported it (setup run twice): nothing changed. */
  | { outcome: "unchanged"; pairingRef: string }
  | { outcome: "conflict"; pairingRef: string; userId: string }
  | { outcome: "ignored" };

type AlreadyAttachedIgnoredReason = "malformed" | "unknown" | "server_mismatch" | "machine_missing" | "not_live";

function alreadyAttachedIgnored(reason: AlreadyAttachedIgnoredReason, attrs: Record<string, string>): ComputerPairingAlreadyAttachedOutcome {
  addTraceEvent("computer_pairing.ignored", { reason, report: "already_attached", ...attrs });
  return { outcome: "ignored" };
}

/**
 * `raft-computer setup /<slug> --pair <id>` on a machine already attached to
 * that server (#171): its Computer key reports it, so the window that holds
 * the pairing stops waiting for a new connection.
 *
 * `reporter` is the presenting key's own live Computer (internalComputer's
 * ownComputerOrRefuse): its server and machine come from the key, never from
 * the request. Recorded only when that server is the pairing's and the machine
 * is that server's, while the pairing is live and unused. A pairing another
 * request or another machine already used is voided as a conflict (the id was
 * seen by two machines); the same machine reporting again changes nothing.
 * It grants nothing and approves nothing: the pairing just ends, and its
 * owner's window reads the machine's name from it.
 */
export async function reportComputerPairingAlreadyAttached(input: {
  rawPairingId: unknown;
  reporter: { serverId: string; machineId: string; computerId: string };
}, now = new Date()): Promise<ComputerPairingAlreadyAttachedOutcome> {
  const reporterAttrs = { computer_id: input.reporter.computerId, machine_id: input.reporter.machineId };
  const pairingId = parsePairingId(input.rawPairingId);
  if (!pairingId) return alreadyAttachedIgnored("malformed", reporterAttrs);
  const pairingHash = hashComputerPairingId(pairingId);
  const db = getDb();
  const [pairing] = await db
    .select({ id: computerPairings.id, userId: computerPairings.userId, serverId: computerPairings.serverId })
    .from(computerPairings)
    .innerJoin(servers, and(eq(servers.id, computerPairings.serverId), isNull(servers.deletedAt)))
    .where(eq(computerPairings.pairingHash, pairingHash));
  if (!pairing) return alreadyAttachedIgnored("unknown", { pairing_hash_prefix: hashPrefix(pairingHash), ...reporterAttrs });
  const refAttrs = { pairing_ref: pairing.id, ...reporterAttrs };
  if (pairing.serverId !== input.reporter.serverId) return alreadyAttachedIgnored("server_mismatch", refAttrs);
  const [machine] = await db.select({ id: machines.id }).from(machines)
    .where(and(eq(machines.id, input.reporter.machineId), eq(machines.serverId, pairing.serverId)))
    .limit(1);
  if (!machine) return alreadyAttachedIgnored("machine_missing", refAttrs);
  const live = and(
    eq(computerPairings.id, pairing.id),
    gt(computerPairings.expiresAt, now),
    isNull(computerPairings.voidedAt),
    isNull(computerPairings.consumedAt),
  );
  // First use of the id: record it (CAS on a live pairing no request linked).
  const [recorded] = await db.update(computerPairings)
    .set({ alreadyAttachedMachineId: machine.id, alreadyAttachedAt: now })
    .where(and(live, isNull(computerPairings.linkedDeviceAuthorizationId), isNull(computerPairings.alreadyAttachedAt)))
    .returning({ id: computerPairings.id });
  if (recorded) {
    addTraceEvent("computer_pairing.already_attached", refAttrs);
    return { outcome: "recorded", pairingRef: pairing.id, userId: pairing.userId };
  }
  // The same machine again (setup run twice): already recorded, nothing to do.
  const [sameMachine] = await db.select({ id: computerPairings.id }).from(computerPairings)
    .where(and(eq(computerPairings.id, pairing.id), isNull(computerPairings.voidedAt), eq(computerPairings.alreadyAttachedMachineId, machine.id)));
  if (sameMachine) return { outcome: "unchanged", pairingRef: pairing.id };
  // A request linked, or another machine reported: the id was seen by two
  // machines. Void it, as a second request does; but not over a linked
  // request already resolved elsewhere (approved, denied or expired on the
  // device page), which ended the pairing as it is.
  const [linkedRequest] = await db
    .select({ status: deviceAuthorizations.status, expiresAt: deviceAuthorizations.expiresAt })
    .from(computerPairings)
    .innerJoin(deviceAuthorizations, eq(deviceAuthorizations.id, computerPairings.linkedDeviceAuthorizationId))
    .where(eq(computerPairings.id, pairing.id));
  if (linkedRequest && (linkedRequest.status !== "pending" || linkedRequest.expiresAt <= now)) {
    return alreadyAttachedIgnored("not_live", refAttrs);
  }
  const [conflicted] = await db.update(computerPairings)
    .set({ conflictAt: now, voidedAt: now, voidReason: "conflict" })
    .where(and(live, or(isNotNull(computerPairings.linkedDeviceAuthorizationId), isNotNull(computerPairings.alreadyAttachedAt))))
    .returning({ id: computerPairings.id });
  if (conflicted) {
    addTraceEvent("computer_pairing.voided", { ...refAttrs, reason: "conflict" satisfies ComputerPairingVoidReason });
    return { outcome: "conflict", pairingRef: pairing.id, userId: pairing.userId };
  }
  return alreadyAttachedIgnored("not_live", refAttrs);
}

/** The reported machine's id and name, for the owner's window (null when it has none, or the machine is gone). */
export async function alreadyAttachedMachineOf(row: Pick<PairingRow, "alreadyAttachedMachineId" | "serverId">): Promise<{ id: string; name: string } | null> {
  if (!row.alreadyAttachedMachineId) return null;
  const [machine] = await getDb().select({ id: machines.id, name: machines.name }).from(machines)
    .where(and(eq(machines.id, row.alreadyAttachedMachineId), eq(machines.serverId, row.serverId)))
    .limit(1);
  return machine ?? null;
}
