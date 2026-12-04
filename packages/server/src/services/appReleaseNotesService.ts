// App release notes (#proj-apps:#111, docs/raft-app/release-notes.md), behind
// app_release_notes_v0.
//
// Writing (add, withdraw) and the developers' list: the App's own Server only,
// by whoever may edit the App there (a person with manageIntegrations, checked
// by the route as PATCH /clients/:clientId does; an agent that owns the App or
// is a server admin, getAgentAppAuthority, checked here under the App's row
// lock). Content is immutable: there is no update.
//
// The state of a new note is decided under the App's row lock: a server_local
// App's note is `internal` (no review: only its own Server reads it); any other
// App's is `pending_review` until App Admin decides (PR 2). Sharing a
// server_local App later never promotes its `internal` notes.
//
// Reading: on the App's own Server, `internal` and `approved`; on any other
// Server that may see the App (installed there, or listed in the Marketplace),
// `approved` only. `withdrawn`, `pending_review` and `rejected` only in the
// developers' list.
import {
  APP_RELEASE_NOTE_DEVELOPER_LIST_LIMIT,
  APP_RELEASE_NOTE_PENDING_REVIEW_MAX,
  APP_RELEASE_NOTE_READER_LIST_LIMIT,
  APP_RELEASE_NOTE_REFUSAL_CODES,
  APP_RELEASE_NOTE_WRITE_WINDOW_SECONDS,
  APP_RELEASE_NOTE_WRITES_PER_WINDOW,
  APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
  normalizeAppReleaseNoteInput,
  normalizeAppReleaseNoteReason,
  type AppReleaseNoteDeveloperView,
  type AppReleaseNoteState,
  type AppReleaseNoteView,
} from "@botiverse/raft-shared";
import { and, desc, eq, gte, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { appReleaseNotes, oauthClientInstalls, oauthClients } from "../db/schema";
import { RefusalError, type RefusalInput } from "../lib/refusal";
import { evaluateFeatureFlag } from "./featureFlagService";
import { oauthClientHasKey } from "./oauthClientKeys";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";
import { getAgentAppAuthority } from "./oauthService";

export type AppReleaseNoteActor = { type: "human" | "agent"; id: string };

/** The App as its developers name it: by id (the web, its own Server's UUID) or by any of its client ids (agents). */
export type AppReleaseNoteAppRef = { by: "id"; id: string } | { by: "key"; key: string };

export const APP_RELEASE_NOTE_REFUSALS = {
  unavailable: {
    code: APP_RELEASE_NOTE_REFUSAL_CODES.unavailable,
    error: "Release notes are not available for Apps on this Server yet.",
  },
  pendingLimit: {
    code: APP_RELEASE_NOTE_REFUSAL_CODES.pendingLimit,
    error: `This App already has ${APP_RELEASE_NOTE_PENDING_REVIEW_MAX} release notes waiting for review: wait for a decision, or withdraw one, before writing another.`,
  },
  noteNotFound: {
    code: APP_RELEASE_NOTE_REFUSAL_CODES.notFound,
    error: "This App has no release note with that id: list its notes to see their ids.",
  },
  appNotFound: {
    code: "app_not_found",
    error: "No app you can see on this server has that id: check the id, or list the apps you manage.",
  },
  authority: {
    code: "APP_MANAGE_AUTHORITY_REQUIRED",
    error: "Only this app's owner or a current server admin can write or withdraw its release notes: ask one of them to do it.",
  },
} as const satisfies Record<string, RefusalInput>;

/** Whether release notes exist on this Server (missing or failing flag = off). */
export async function isAppReleaseNotesEnabled(serverId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: APP_RELEASE_NOTES_FEATURE_FLAG_KEY, serverId }, executor)).enabled;
  } catch (err) {
    console.warn("[app-release-notes] flag evaluation failed; reading it as off", err instanceof Error ? err.message : err);
    return false;
  }
}

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

const APP_COLUMNS = {
  id: oauthClients.id,
  serverId: oauthClients.serverId,
  clientKey: oauthClients.clientId,
  name: oauthClients.name,
  appType: oauthClients.appType,
};
type DeveloperApp = { id: string; serverId: string; clientKey: string; name: string; appType: string };

function appRefPredicate(ref: AppReleaseNoteAppRef): SQL {
  return ref.by === "id" ? eq(oauthClients.id, ref.id) : oauthClientHasKey(ref.key);
}

/**
 * The App on its own Server, for its developers (FOR UPDATE when `lock`), with
 * the agent's authority checked in the same transaction. A person's authority
 * is the route's manageIntegrations check.
 */
async function developerApp(tx: Tx, input: { sourceServerId: string; app: AppReleaseNoteAppRef; actor: AppReleaseNoteActor; lock: boolean }): Promise<DeveloperApp> {
  const query = tx.select(APP_COLUMNS).from(oauthClients).where(and(
    appRefPredicate(input.app),
    eq(oauthClients.serverId, input.sourceServerId),
    or(eq(oauthClients.appType, "server_local"), eq(oauthClients.appType, "third_party_global")),
    oauthClientIsUserManagedPredicate(),
  )).limit(1);
  const [app] = input.lock ? await query.for("update") : await query;
  if (!app) throw new RefusalError(404, APP_RELEASE_NOTE_REFUSALS.appNotFound);
  if (input.actor.type === "agent") {
    const authority = await getAgentAppAuthority(tx as unknown as ReturnType<typeof getDb>, {
      serverId: input.sourceServerId,
      clientId: app.id,
      actorAgentId: input.actor.id,
    });
    if (!authority) throw new RefusalError(403, APP_RELEASE_NOTE_REFUSALS.authority);
  }
  return app;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

type NoteRow = typeof appReleaseNotes.$inferSelect;

function readerView(row: Pick<NoteRow, "id" | "title" | "body" | "createdAt">): AppReleaseNoteView {
  return { id: row.id, title: row.title, body: row.body, createdAt: row.createdAt.toISOString() };
}

function developerView(row: NoteRow): AppReleaseNoteDeveloperView {
  return {
    ...readerView(row),
    state: row.state,
    createdByType: row.createdByType,
    rejectReason: row.rejectReason,
    reviewedAt: iso(row.reviewedAt),
    withdrawnAt: iso(row.withdrawnAt),
    withdrawReason: row.withdrawReason,
  };
}

export type AppReleaseNoteAppSummary = {
  clientId: string;
  clientKey: string;
  clientName: string;
};

function appSummary(app: DeveloperApp): AppReleaseNoteAppSummary {
  return { clientId: app.id, clientKey: app.clientKey, clientName: app.name };
}

/**
 * Writes one note on the App's own Server. Under the App's row lock: its type
 * (the new note's state), the pending count (at most
 * APP_RELEASE_NOTE_PENDING_REVIEW_MAX) and the hourly write count.
 */
export async function createAppReleaseNote(input: {
  sourceServerId: string;
  app: AppReleaseNoteAppRef;
  actor: AppReleaseNoteActor;
  title: unknown;
  body: unknown;
  now?: Date;
}): Promise<{ app: AppReleaseNoteAppSummary; note: AppReleaseNoteDeveloperView }> {
  if (!await isAppReleaseNotesEnabled(input.sourceServerId)) throw new RefusalError(403, APP_RELEASE_NOTE_REFUSALS.unavailable);
  const content = normalizeAppReleaseNoteInput({ title: input.title, body: input.body });
  if (!content.ok) throw new RefusalError(400, { code: APP_RELEASE_NOTE_REFUSAL_CODES.invalid, error: content.error });
  const now = input.now ?? new Date();
  return getDb().transaction(async (tx) => {
    const app = await developerApp(tx, { ...input, lock: true });
    const state: AppReleaseNoteState = app.appType === "server_local" ? "internal" : "pending_review";
    if (state === "pending_review") {
      const [{ pending }] = await tx.select({ pending: sql<number>`count(*)::int` }).from(appReleaseNotes)
        .where(and(eq(appReleaseNotes.clientId, app.id), eq(appReleaseNotes.state, "pending_review")));
      if (pending >= APP_RELEASE_NOTE_PENDING_REVIEW_MAX) throw new RefusalError(409, APP_RELEASE_NOTE_REFUSALS.pendingLimit);
    }
    const windowStart = new Date(now.getTime() - APP_RELEASE_NOTE_WRITE_WINDOW_SECONDS * 1000);
    const recent = await tx.select({ createdAt: appReleaseNotes.createdAt }).from(appReleaseNotes)
      .where(and(eq(appReleaseNotes.clientId, app.id), gte(appReleaseNotes.createdAt, windowStart)))
      .orderBy(desc(appReleaseNotes.createdAt))
      .limit(APP_RELEASE_NOTE_WRITES_PER_WINDOW);
    if (recent.length >= APP_RELEASE_NOTE_WRITES_PER_WINDOW) {
      const oldest = recent[recent.length - 1]!.createdAt.getTime();
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + APP_RELEASE_NOTE_WRITE_WINDOW_SECONDS * 1000 - now.getTime()) / 1000));
      throw new RefusalError(429, {
        code: APP_RELEASE_NOTE_REFUSAL_CODES.rateLimited,
        error: `This App has written ${APP_RELEASE_NOTE_WRITES_PER_WINDOW} release notes in the last hour: wait before writing another.`,
        retryAfterSeconds,
      });
    }
    const [row] = await tx.insert(appReleaseNotes).values({
      clientId: app.id,
      title: content.title,
      body: content.body,
      state,
      createdByType: input.actor.type,
      createdById: input.actor.id,
      createdAt: now,
    }).returning();
    return { app: appSummary(app), note: developerView(row!) };
  });
}

/**
 * Withdraws one of the App's notes, whatever its state; a withdrawn note is
 * answered as it is (`alreadyWithdrawn`), so a retry is safe.
 */
export async function withdrawAppReleaseNote(input: {
  sourceServerId: string;
  app: AppReleaseNoteAppRef;
  actor: AppReleaseNoteActor;
  noteId: string;
  reason?: unknown;
  now?: Date;
}): Promise<{ app: AppReleaseNoteAppSummary; note: AppReleaseNoteDeveloperView; alreadyWithdrawn: boolean }> {
  if (!await isAppReleaseNotesEnabled(input.sourceServerId)) throw new RefusalError(403, APP_RELEASE_NOTE_REFUSALS.unavailable);
  const reason = normalizeAppReleaseNoteReason(input.reason);
  if (!reason.ok) throw new RefusalError(400, { code: APP_RELEASE_NOTE_REFUSAL_CODES.invalid, error: reason.error });
  return getDb().transaction(async (tx) => {
    const app = await developerApp(tx, { ...input, lock: true });
    if (!isUuid(input.noteId)) throw new RefusalError(404, APP_RELEASE_NOTE_REFUSALS.noteNotFound);
    const [note] = await tx.select().from(appReleaseNotes)
      .where(and(eq(appReleaseNotes.id, input.noteId), eq(appReleaseNotes.clientId, app.id)))
      .limit(1)
      .for("update");
    if (!note) throw new RefusalError(404, APP_RELEASE_NOTE_REFUSALS.noteNotFound);
    if (note.state === "withdrawn") return { app: appSummary(app), note: developerView(note), alreadyWithdrawn: true };
    const [row] = await tx.update(appReleaseNotes).set({
      state: "withdrawn",
      withdrawnAt: input.now ?? new Date(),
      withdrawnByType: input.actor.type,
      withdrawnById: input.actor.id,
      withdrawReason: reason.reason,
    }).where(eq(appReleaseNotes.id, note.id)).returning();
    return { app: appSummary(app), note: developerView(row!), alreadyWithdrawn: false };
  });
}

/**
 * Every note of the App, newest first, with its state: its developers' view on
 * its own Server. While the flag is off there: no notes, `available: false`.
 */
export async function listAppReleaseNotesForDevelopers(input: {
  sourceServerId: string;
  app: AppReleaseNoteAppRef;
  actor: AppReleaseNoteActor;
}): Promise<{ app: AppReleaseNoteAppSummary; available: boolean; notes: AppReleaseNoteDeveloperView[]; hasMore: boolean }> {
  return getDb().transaction(async (tx) => {
    const app = await developerApp(tx, { ...input, lock: false });
    if (!await isAppReleaseNotesEnabled(input.sourceServerId, tx)) return { app: appSummary(app), available: false, notes: [], hasMore: false };
    const rows = await tx.select().from(appReleaseNotes)
      .where(eq(appReleaseNotes.clientId, app.id))
      .orderBy(desc(appReleaseNotes.createdAt), desc(appReleaseNotes.id))
      .limit(APP_RELEASE_NOTE_DEVELOPER_LIST_LIMIT + 1);
    return {
      app: appSummary(app),
      available: true,
      notes: rows.slice(0, APP_RELEASE_NOTE_DEVELOPER_LIST_LIMIT).map(developerView),
      hasMore: rows.length > APP_RELEASE_NOTE_DEVELOPER_LIST_LIMIT,
    };
  });
}

/**
 * The states a reader on `readerServerId` may read for this App, or null when
 * the App is not one that Server may see. Its own Server: `internal` and
 * `approved`. Another Server: `approved` only, and only for an enabled
 * third_party_global App installed there or listed in the Marketplace.
 */
async function readableStates(executor: DatabaseExecutor, clientId: string, readerServerId: string): Promise<{ app: AppReleaseNoteAppSummary; states: AppReleaseNoteState[] } | null> {
  const [app] = await executor.select({
    ...APP_COLUMNS,
    enabled: oauthClients.enabled,
    publishStatus: oauthClients.publishStatus,
    humanMarketplaceVisible: oauthClients.humanMarketplaceVisible,
    installationId: oauthClientInstalls.id,
  }).from(oauthClients)
    .leftJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, readerServerId)))
    .where(and(eq(oauthClients.id, clientId), oauthClientIsUserManagedPredicate()))
    .limit(1);
  if (!app) return null;
  if (app.serverId === readerServerId) return { app: appSummary(app), states: ["internal", "approved"] };
  const listed = (app.publishStatus === "published" || app.publishStatus === "unpublish_requested") && app.humanMarketplaceVisible;
  if (app.appType !== "third_party_global" || !app.enabled || !(app.installationId || listed)) return null;
  return { app: appSummary(app), states: ["approved"] };
}

/**
 * The notes a person or agent on `readerServerId` may read for the App,
 * newest first (at most APP_RELEASE_NOTE_READER_LIST_LIMIT). Null: no App
 * this Server may see. While the flag is off on the reader's Server: no
 * notes, `available: false`.
 */
export async function listVisibleAppReleaseNotes(input: {
  readerServerId: string;
  clientId: string;
}): Promise<{ app: AppReleaseNoteAppSummary; available: boolean; notes: AppReleaseNoteView[]; hasMore: boolean } | null> {
  if (!isUuid(input.clientId)) return null;
  const db = getDb();
  const readable = await readableStates(db, input.clientId, input.readerServerId);
  if (!readable) return null;
  if (!await isAppReleaseNotesEnabled(input.readerServerId)) return { app: readable.app, available: false, notes: [], hasMore: false };
  const rows = await db.select({ id: appReleaseNotes.id, title: appReleaseNotes.title, body: appReleaseNotes.body, createdAt: appReleaseNotes.createdAt })
    .from(appReleaseNotes)
    .where(and(eq(appReleaseNotes.clientId, input.clientId), inArray(appReleaseNotes.state, readable.states)))
    .orderBy(desc(appReleaseNotes.createdAt), desc(appReleaseNotes.id))
    .limit(APP_RELEASE_NOTE_READER_LIST_LIMIT + 1);
  return {
    app: readable.app,
    available: true,
    notes: rows.slice(0, APP_RELEASE_NOTE_READER_LIST_LIMIT).map(readerView),
    hasMore: rows.length > APP_RELEASE_NOTE_READER_LIST_LIMIT,
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}
