// The chat messages that link a first-party object, for one viewer
// (#proj-workspace:#336 step 2, "Linked from"): core's read of the rows
// services/messageReferences.ts writes (object_references, source
// `message`), joined to the live messages and filtered by who may read them
// in the same statement, so a page and its count hold only what the viewer
// can read now. Apps reach it through platform/references (messageBacklinks).
//
// Who reads what, the rules of message search (searchService
// searchMessagesForUser / searchMessagesForAgent):
// - the viewer's visible conversations (visibilityService
//   visibleRootChannelIds: an agent's through filterAgentAccessibleChannelIds,
//   a delegated assistant's its owner's, narrowed by the owner's DM switch),
//   as one condition on the message's channel (visibleConversationSql, the
//   channel side of search's row check: a local channel of the viewer's
//   server, or a joint's canonical storage the viewer sees through its own
//   projection); a person who is a guest of the server only in the
//   conversations listed to them (listChannels, search's guest prefilter);
//   the caller's `allowedRootChannelIds` narrow it further (a personal
//   assistant confined to its owner's DM: intersectVisibleRoots), never
//   widen it;
// - the plan's history window of the viewer's server
//   (getServerHistoryWindowForRead: created after the cutoff);
// - live: `m.deleted_at IS NULL` (a retraction), the channel not deleted;
//   chat messages only (`message_type = 'chat'`: a system line is no
//   discussion, and the backfill reads only chat messages).
// A legacy thread with no parent message is left out (there is no
// conversation to name it by without a lookup per row).
//
// Stale rows: a message's rows are replaced after the commit of each edit
// (messageReferences.ts), so for a moment, or for good when a write failed,
// a row can name an object the text no longer links. The page re-reads each
// message's text now (firstPartyAppMessageLinks.messageObjectLinks, the walk
// the rows were written from) and drops one that no longer links the target.
// To keep such rows out of the count too, the statement also asks that the
// text still names one of Raft's link hosts (messageReferenceHosts, the
// check a new message's write makes: a `strpos` per host). Known limit: a
// message that still names some Raft address, but no longer this object,
// is still counted (not listed).
//
// Each page row's excerpt is read from the message's text in the same
// statement (never stored): plain text (shared notificationPlainText, what
// notification and outline previews read: no Markdown, a link by its text),
// on one line, at most MESSAGE_BACKLINK_EXCERPT_CHARS. The target's own
// address written bare is left out of it before the cut (excerptWithoutTarget):
// every row links the same object, the one the reader is looking at, and its
// address would take most of the line from the words around it
// (#proj-workspace:#401).
//
// Discussions (#proj-workspace:#401): a reader asks where the object is talked
// about, so the unit told is a discussion, a top-level message with the thread
// under it, not each message that carries the link. `discussions` counts those
// (distinct thread roots, a message outside a thread its own); a thread
// reply's row also says the message its thread hangs off (`threadRoot`: its
// excerpt), read in the page's statement by the thread channel's parent
// message, which names the discussion as search names a thread by its parent
// (its text, not who sent it: a sender is said of a message that links the
// object). It is left out when that message is gone, is no chat
// message, or is older than the history window.
//
// Original message (#proj-workspace:#426): when `originMessageId` is passed,
// that message is always placed first (`isOrigin: true`) whenever the viewer
// can read it under the same visibility and history-window rules — moved to
// index 0 when already on the newest page, or fetched in one O(1) lookup and
// prepended within `limit` when absent (saved from an attachment, edited away
// from the link, or older than the newest `limit`), unioning its discussion
// into `discussions.total` without double-counting.
//
// Cost: a constant number of queries, however many messages link the
// object: the viewer's role, the visible conversations
// (visibleRootChannelIds' own few) and the history window at once (a
// guest's channel list after them); then the two counts and the page at
// once, each over the target's rows (idx_object_references_target), each
// message by its primary key and its channel by its own (the page a thread's
// parent message by its primary key too). The messages' count stops at
// `countCap + 1` rows; the discussions' count and the page read every visible
// linking message (no index orders or groups them), which is the target's
// backlinks, not the server's messages.
import { sql, type SQL } from "drizzle-orm";
import { isGuestRole, notificationPlainText } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { channels, messages, tasks } from "../db/schema";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { UUID_RE } from "../lib/messageId";
import { listChannels } from "./channelService";
import { messageObjectLinks } from "./firstPartyAppMessageLinks";
import { historyLimitedPreview } from "./historyPreview";
import { getServerHistoryWindowForRead } from "./historyWindow";
import { MESSAGE_REFERENCE_SOURCE_KIND, messageReferenceHosts } from "./messageReferences";
import { OBJECT_REFERENCES_MAX_PER_SOURCE, sourcesReferencingSql } from "./objectReferences";
import {
  assertNeverViewActor,
  intersectVisibleRoots,
  uuidArray,
  visibleConversationSql,
  visibleRootChannelIds,
  type ViewActor,
  type VisibleRoots,
} from "./visibilityService";

/** The most characters of a message's excerpt (its plain text on one line, "…" included). */
export const MESSAGE_BACKLINK_EXCERPT_CHARS = 120;

/** A message that links the object, where the viewer reads it. */
export interface MessageBacklink {
  messageId: string;
  /** Its top-level conversation as the viewer's server has it: a thread's or task conversation's parent; a joint by the viewer's projection. */
  conversationId: string;
  /** For a reply in a thread: the message the thread hangs off. Null otherwise (a task conversation's message too). */
  threadRootId: string | null;
  /** For a message in a task conversation: the task it belongs to (`conversationChannelId` null when stored in joint storage). Null otherwise. */
  task: { taskId: string; taskNumber: number; taskTitle: string; conversationChannelId: string | null } | null;
  /** Who sent it, as stored. */
  sender: { type: "user" | "agent" | "external_projection"; id: string };
  createdAt: Date;
  /** Its text now, as plain text on one line, at most MESSAGE_BACKLINK_EXCERPT_CHARS, without the target's own bare address. */
  excerpt: string;
  /** For a reply in a thread: the message the thread hangs off, as the viewer reads it now; null otherwise, or where it is gone or outside the history window. */
  threadRoot: { excerpt: string } | null;
  /** True when this message is the object's original message (`originMessageId`, #proj-workspace:#426). */
  isOrigin?: boolean;
  /** True when this message's current text still links `target` (always true for linking rows; may be false for an attachment/edited origin). */
  linksTarget?: boolean;
}

/**
 * The newest messages that link the object (`items`), how many the viewer can
 * read (`total`, up to the cap; `capped` past it), and how many discussions
 * they are in (`discussions`: a thread once, a message outside a thread its
 * own; counted and capped the same way).
 */
export interface MessageBacklinks {
  items: MessageBacklink[];
  total: number;
  capped: boolean;
  discussions: { total: number; capped: boolean };
}

const NONE: MessageBacklinks = { items: [], total: 0, capped: false, discussions: { total: 0, capped: false } };

/** A person whose guest role narrows what they read (search's guest prefilter): a user, or a delegated assistant's owner. */
function personOf(viewer: ViewActor): string | null {
  switch (viewer.type) {
    case "user":
    case "delegated":
      return viewer.id;
    case "agent":
      return null;
    default:
      return assertNeverViewActor(viewer);
  }
}

/** The canonical storage channels of the visible joint roots (search's jointStorageRootIds). */
const jointStorageRootIds = (roots: VisibleRoots): string[] =>
  roots.roots.flatMap((root) => {
    const storage = root.type === "joint" ? roots.jointStorageByLocalId.get(root.id) : undefined;
    return storage ? [storage] : [];
  });

/**
 * The viewer's visible conversations, narrowed for a guest (their listed
 * channels) and by `allowed`: search's set, in a constant number of queries.
 */
async function readableRoots(viewer: ViewActor, allowed: readonly string[] | undefined): Promise<VisibleRoots> {
  const person = personOf(viewer);
  const [visible, role] = await Promise.all([
    visibleRootChannelIds(viewer),
    person === null ? null : getActorServerRoleInServer(viewer.serverId, "user", person),
  ]);
  let roots = visible;
  if (person !== null && isGuestRole(role)) {
    roots = intersectVisibleRoots(roots, (await listChannels(viewer.serverId, person, { archived: "include" })).map((channel) => channel.id));
  }
  return allowed ? intersectVisibleRoots(roots, allowed) : roots;
}

/** The visibility, liveness, parent, and history-window predicates shared by linking backlinks and an origin fallback. */
function readableChatMessageWhere(
  m: "m" | "m2",
  c: "c" | "c2",
  t: "t" | "t2",
  roots: VisibleRoots,
  cutoff: Date | undefined,
): SQL {
  const mCol = (col: string) => sql.raw(`${m}.${col}`);
  const cCol = (col: string) => sql.raw(`${c}.${col}`);
  const tCol = (col: string) => sql.raw(`${t}.${col}`);
  return sql`${mCol("deleted_at")} IS NULL
      AND ${mCol("message_type")} = 'chat'
      AND ${cCol("deleted_at")} IS NULL
      AND ${visibleConversationSql(roots, cCol("id"), cCol("parent_channel_id"))}
      AND (${cCol("server_id")} = ${roots.serverId} OR COALESCE(${cCol("parent_channel_id")}, ${cCol("id")}) = ANY(${uuidArray(jointStorageRootIds(roots))}))
      AND (${cCol("type")} NOT IN ('thread', 'task') OR (${cCol("parent_channel_id")} IS NOT NULL AND ((${cCol("type")} = 'task' AND ${tCol("id")} IS NOT NULL) OR (${cCol("type")} = 'thread' AND ${cCol("parent_message_id")} IS NOT NULL))))
      ${cutoff ? sql`AND ${mCol("created_at")} > ${cutoff.toISOString()}::timestamptz` : sql``}`;
}

/** The linking-message predicates on `m`: referenced in `object_references` and still naming one of Raft's link hosts. */
function linkingMessageFilter(m: "m" | "m2", target: { kind: string; id: string }, hosts: readonly string[]): SQL {
  const mId = sql.raw(`${m}.id`);
  const mContent = sql.raw(`${m}.content`);
  return sql`${mId} IN ${sourcesReferencingSql(MESSAGE_REFERENCE_SOURCE_KIND, target, { uuid: true })}
      AND strpos(${mContent}, '://') > 0
      AND (${sql.join(hosts.map((host) => sql`strpos(lower(${mContent}), ${host}) > 0`), sql` OR `)})`;
}

/**
 * The FROM and WHERE of the viewer's messages that link `target` (the
 * header's rules), `m` the message and `c` its channel.
 */
function linkingMessagesSql(target: { kind: string; id: string }, roots: VisibleRoots, cutoff: Date | undefined, hosts: readonly string[]): SQL {
  return sql`FROM ${messages} m
    JOIN ${channels} c ON c.id = m.channel_id
    LEFT JOIN ${tasks} t ON c.type = 'task' AND t.id = c.task_id
    WHERE ${linkingMessageFilter("m", target, hosts)}
      AND ${readableChatMessageWhere("m", "c", "t", roots, cutoff)}`;
}

interface PageRow {
  id: string;
  content: string;
  sender_type: MessageBacklink["sender"]["type"];
  sender_id: string;
  created_at: Date | string;
  root_id: string;
  thread_root_id: string | null;
  thread_root_content: string | null;
  task_id: string | null;
  task_number: number | null;
  task_title: string | null;
  task_channel_id: string | null;
}

interface OriginRow extends PageRow {
  discussion_counted: boolean;
}

/** Whether `content`'s links still name `target` (the walk the rows were written from). */
const stillLinks = (content: string, target: { kind: string; id: string }): boolean =>
  messageObjectLinks(content, OBJECT_REFERENCES_MAX_PER_SOURCE).some((link) => link.entry.objectKind.kind === target.kind && link.id === target.id);

/**
 * `content` as an excerpt: its plain text on one line, cut at
 * MESSAGE_BACKLINK_EXCERPT_CHARS, the target's own address left out where it
 * is written bare (a link with words keeps its words, which is all the plain
 * text has of it), with the colon that only led up to it at the end. "" for a
 * message that says nothing else.
 */
export function excerptWithoutTarget(content: string, target: { kind: string; id: string }): string {
  let text = content;
  for (const link of messageObjectLinks(content, OBJECT_REFERENCES_MAX_PER_SOURCE)) {
    if (link.bare && link.entry.objectKind.kind === target.kind && link.id === target.id) text = text.split(link.href).join(" ");
  }
  const plain = text === content ? notificationPlainText(content) : notificationPlainText(text).replace(/\s*[:：]\s*$/u, "");
  return historyLimitedPreview(plain, MESSAGE_BACKLINK_EXCERPT_CHARS) ?? "";
}

/** Map a visible message row to a MessageBacklink, or null when its projection isn't in `localRoots`. */
function toMessageBacklink(
  row: PageRow,
  localByStorage: ReadonlyMap<string, string>,
  localRoots: ReadonlySet<string>,
  target: { kind: string; id: string },
  isOrigin: boolean,
  linksTarget: boolean,
): MessageBacklink | null {
  const fromJointStorage = localByStorage.has(row.root_id);
  const conversationId = localByStorage.get(row.root_id) ?? row.root_id;
  if (!localRoots.has(conversationId)) return null;
  return {
    messageId: row.id,
    conversationId,
    threadRootId: row.thread_root_id,
    task: row.task_id !== null && row.task_number !== null
      ? {
          taskId: row.task_id,
          taskNumber: Number(row.task_number),
          taskTitle: row.task_title ?? "",
          conversationChannelId: fromJointStorage ? null : row.task_channel_id,
        }
      : null,
    sender: { type: row.sender_type, id: row.sender_id },
    createdAt: new Date(row.created_at),
    excerpt: excerptWithoutTarget(row.content, target),
    threadRoot: row.thread_root_id !== null && row.thread_root_content !== null
      ? { excerpt: excerptWithoutTarget(row.thread_root_content, target) }
      : null,
    ...(isOrigin ? { isOrigin: true } : {}),
    linksTarget,
  };
}

/**
 * The chat messages that link `target` (a registered object kind and id) as
 * `viewer` reads them (the header's rules): the newest `limit`, each where
 * the viewer reads it, and how many there are, counted up to `countCap`
 * (`capped` past it). When `originMessageId` is given (#proj-workspace:#426),
 * that message is always placed first (`isOrigin: true`) when readable by
 * `viewer` — moved to index 0 when already on the page, or prepended (within
 * `limit`) when absent (e.g. saved from an attachment, edited to drop the
 * link, or older than the newest `limit`), updating `discussions.total` as a
 * deduplicated union. The caller decides whether the viewer is told of
 * messages at all (an Artifact's: only a reader inside its server).
 */
export async function messageBacklinks(
  viewer: ViewActor,
  target: { kind: string; id: string },
  opts: { limit: number; countCap: number; allowedRootChannelIds?: readonly string[]; originMessageId?: string | null },
): Promise<MessageBacklinks> {
  const hosts = messageReferenceHosts();
  if (hosts.length === 0 || opts.limit <= 0) return NONE;
  const [roots, window] = await Promise.all([
    readableRoots(viewer, opts.allowedRootChannelIds),
    getServerHistoryWindowForRead(viewer.serverId),
  ]);
  if (roots.roots.length === 0) return NONE;
  const linking = linkingMessagesSql(target, roots, window.cutoff, hosts);
  const db = getDb();
  // The message a discussion hangs off: a thread's parent message, else the message itself.
  const discussionRoot = sql`COALESCE(CASE WHEN c.type = 'thread' THEN c.parent_message_id END, m.id)`;
  const [counted, discussed, page] = await Promise.all([
    db.execute(sql`SELECT count(*)::int AS n FROM (SELECT 1 ${linking} LIMIT ${opts.countCap + 1}) linking`),
    db.execute(sql`SELECT count(*)::int AS n FROM (SELECT DISTINCT ${discussionRoot} ${linking} LIMIT ${opts.countCap + 1}) discussed`),
    // `r`: a thread's parent message, where the viewer still reads it (live, a chat message, inside the history window).
    db.execute(sql`SELECT page.*, r.content AS thread_root_content
      FROM (
        SELECT m.id AS message_id, m.id::text AS id, m.content, m.sender_type, m.sender_id, m.created_at,
          (CASE WHEN c.type IN ('thread', 'task') THEN c.parent_channel_id ELSE c.id END)::text AS root_id,
          (CASE WHEN c.type = 'thread' THEN c.parent_message_id END) AS thread_root_uuid,
          (CASE WHEN c.type = 'thread' THEN c.parent_message_id END)::text AS thread_root_id,
          (CASE WHEN c.type = 'task' THEN t.id END)::text AS task_id,
          (CASE WHEN c.type = 'task' THEN t.task_number END) AS task_number,
          (CASE WHEN c.type = 'task' THEN t.title END) AS task_title,
          (CASE WHEN c.type = 'task' AND c.server_id = ${roots.serverId} THEN c.id END)::text AS task_channel_id
        ${linking}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ${opts.limit}
      ) page
      LEFT JOIN ${messages} r ON r.id = page.thread_root_uuid
        AND r.deleted_at IS NULL
        AND r.message_type = 'chat'
        ${window.cutoff ? sql`AND r.created_at > ${window.cutoff.toISOString()}::timestamptz` : sql``}
      ORDER BY page.created_at DESC, page.message_id DESC`),
  ]);
  const n = Number((counted.rows[0] as { n?: number } | undefined)?.n ?? 0);
  let d = Number((discussed.rows[0] as { n?: number } | undefined)?.n ?? 0);
  // A joint's messages live in its canonical storage: named by the viewer's own projection.
  const localByStorage = new Map([...roots.jointStorageByLocalId].map(([localId, storageId]) => [storageId, localId]));
  const localRoots = new Set(roots.roots.map((root) => root.id));
  const originId = opts.originMessageId && UUID_RE.test(opts.originMessageId) ? opts.originMessageId : null;
  let items = (page.rows as unknown as PageRow[]).flatMap((row): MessageBacklink[] => {
    if (!stillLinks(row.content, target)) return [];
    const mapped = toMessageBacklink(row, localByStorage, localRoots, target, originId !== null && row.id === originId, true);
    return mapped ? [mapped] : [];
  });
  const originIndex = originId !== null ? items.findIndex((item) => item.messageId === originId) : -1;
  if (originIndex > 0) {
    items = [items[originIndex]!, ...items.slice(0, originIndex), ...items.slice(originIndex + 1)];
  }
  if (originId !== null && originIndex === -1) {
    const originResult = await db.execute(sql`SELECT m.id::text AS id, m.content, m.sender_type, m.sender_id, m.created_at,
        (CASE WHEN c.type IN ('thread', 'task') THEN c.parent_channel_id ELSE c.id END)::text AS root_id,
        (CASE WHEN c.type = 'thread' THEN c.parent_message_id END)::text AS thread_root_id,
        r.content AS thread_root_content,
        (CASE WHEN c.type = 'task' THEN t.id END)::text AS task_id,
        (CASE WHEN c.type = 'task' THEN t.task_number END) AS task_number,
        (CASE WHEN c.type = 'task' THEN t.title END) AS task_title,
        (CASE WHEN c.type = 'task' AND c.server_id = ${roots.serverId} THEN c.id END)::text AS task_channel_id,
        EXISTS (
          SELECT 1
          FROM ${messages} m2
          JOIN ${channels} c2 ON c2.id = m2.channel_id
          LEFT JOIN ${tasks} t2 ON c2.type = 'task' AND t2.id = c2.task_id
          WHERE ${linkingMessageFilter("m2", target, hosts)}
            AND ${readableChatMessageWhere("m2", "c2", "t2", roots, window.cutoff)}
            AND COALESCE(CASE WHEN c2.type = 'thread' THEN c2.parent_message_id END, m2.id)
              = COALESCE(CASE WHEN c.type = 'thread' THEN c.parent_message_id END, m.id)
        ) AS discussion_counted
      FROM ${messages} m
      JOIN ${channels} c ON c.id = m.channel_id
      LEFT JOIN ${tasks} t ON c.type = 'task' AND t.id = c.task_id
      LEFT JOIN ${messages} r ON r.id = (CASE WHEN c.type = 'thread' THEN c.parent_message_id END)
        AND r.deleted_at IS NULL
        AND r.message_type = 'chat'
        ${window.cutoff ? sql`AND r.created_at > ${window.cutoff.toISOString()}::timestamptz` : sql``}
      WHERE m.id = ${originId}::uuid
        AND ${readableChatMessageWhere("m", "c", "t", roots, window.cutoff)}
      LIMIT 1`);
    const originRow = (originResult.rows as unknown as OriginRow[])[0];
    if (originRow) {
      const mapped = toMessageBacklink(originRow, localByStorage, localRoots, target, true, stillLinks(originRow.content, target));
      if (mapped) {
        items = [mapped, ...items.slice(0, Math.max(0, opts.limit - 1))];
        if (!originRow.discussion_counted) d += 1;
      }
    }
  }
  return {
    items,
    total: Math.min(n, opts.countCap),
    capped: n > opts.countCap,
    discussions: { total: Math.min(d, opts.countCap), capped: d > opts.countCap },
  };
}
