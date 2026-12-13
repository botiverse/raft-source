/**
 * IM members (Slack / Feishu) named with `@` in a message a Raft member or
 * agent sends to a bridged channel (design #botiverse-raft-IM-bridge:#82,
 * approved by Tenny and Warden; text form agreed with yezizp in
 * #botiverse-raft-im-bridge:c675d495).
 *
 * Read once, in the send's transaction, from the stored body:
 *
 * - `@名字（Slack）` / `@名字（飞书）` names an IM member of the channel's binding
 *   of that provider.
 * - A bare `@名字` is a Raft account first. It names an IM member only when
 *   it did not resolve to a Raft account here and looks like no Raft account
 *   of any server that sees the channel (handles and display names, compared
 *   by confusable skeleton): a look-alike stays text, and the sender is told
 *   to write the marked form.
 * - The member must be one current member of THIS channel's active binding,
 *   in the sender's own server (the selection the outbound send uses), and a
 *   person: a Slack username matches outright, a display name only when one
 *   member has it. No match, two matches, or a member who left: text.
 * - At most IM_MEMBER_MENTIONS_PER_MESSAGE_MAX members per message.
 *
 * A match is written as an `external_mention_facts` row: the member's IM id,
 * the label as written and where (span). The IM send and the Raft chip render
 * from that row only and never look a name up again. A mention gives the
 * member nothing: no channel, binding or DM access; it only reaches someone
 * who already sees the bridged conversation.
 */
import {
  formatImMemberMention,
  IM_MEMBER_MENTIONS_PER_MESSAGE_MAX,
  imMemberLabelNameKey,
  imMemberMentionLabels,
  imMemberOldLabelReplacement,
  imMemberOldLabels,
  imMemberWrittenName,
  imNameCollisionKeys,
  imMemberNameKey,
  matchImMemberName,
  RAFT_REF_USER_NAME_PATTERN,
  type ImMemberMentionLabel,
  type ImMemberNameMatch,
  type ImMemberMentionProvider,
  type ImMemberNameCandidate,
} from "@botiverse/raft-shared";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import type { DatabaseExecutor } from "../db/index";
import {
  agents,
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalBindingAudienceSnapshots,
  externalChannelBindings,
  serverMembers,
  users,
} from "../db/schema";
import { getActiveJointChannelProjectionsByLocalChannel } from "./channelService";
import { outsideNameAsMarkdownText } from "./outsideNameMarkdown";
import { recordFeishuMentionFacts } from "./feishuBridgeMentionFacts";
import { insertExternalMentionFact, resolveExternalMentionFromDurableAuthority } from "./externalProjectionService";

/** What the sender is told about each IM mention it wrote (Tenny #82): only to the sender, never in the body. */
export type ImMemberMentionOutcome =
  | {
    label: string;
    status: "notified";
    provider: ImMemberMentionProvider;
    /** The member's display name and Raft projection id: never the IM's own id. */
    member: { projectionId: string; displayName: string };
  }
  | {
    label: string;
    status: "not_notified";
    reason: ImMemberMentionNotNotifiedReason;
    /** The provider this channel is bridged to (every reason but `ambiguous`): the receipt names it, not "IM". */
    provider?: ImMemberMentionProvider;
    /** `ambiguous` only: the current members of this channel's binding the name fits. */
    candidates?: Array<{ projectionId: string; displayName: string }>;
    /** `old_label` only: the `@名字（Slack）` to write instead, when the name fits one current member. */
    write?: string;
  };

export type ImMemberMentionNotNotifiedReason =
  /** Bare `@x` that looks like a Raft account: write `@x（Slack）`. Never says which account. */
  | "write_marked_form"
  | "no_current_member"
  | "ambiguous"
  | "per_message_limit"
  /** The marker names a provider this channel is not bridged to. */
  | "not_bridged_to_provider"
  /** A member bound by id whose name the message does not write as an IM member's `@`. */
  | "label_not_in_message"
  /** An old-form `+slack:name` / `+feishu:"name"` label, which calls no one (#86, Sage). */
  | "old_label";

interface ImMember extends ImMemberNameCandidate {
  displayName: string;
}

interface BindingRow {
  id: string;
  registrationId: string;
  installId: string;
  connectionEpoch: number;
  bindingEpoch: number;
  providerConversationId: string;
}

const PROVIDERS = new Set<string>(["slack", "feishu"]);

// A Raft `@handle` inside a label (Raft's own mention boundary).
const BARE_HANDLE = new RegExp(`(?<![\\p{L}\\p{N}_-])@(${RAFT_REF_USER_NAME_PATTERN})`, "gu");

/** The server ids that see this local channel: its own, and every active joint sharer's (Warden #82). */
export async function serversSeeingChannel(executor: DatabaseExecutor, serverId: string, channelId: string): Promise<string[]> {
  const projections = await getActiveJointChannelProjectionsByLocalChannel(channelId, executor);
  return [...new Set([serverId, ...projections.map((projection) => projection.serverId)])];
}

/**
 * The confusable keys of every Raft name an `@` can mean on `serverIds`: the
 * handles and display names of their members and live agents (Tenny #82
 * point 1). One read per message, then compared in memory.
 */
export async function raftNameCollisionKeys(executor: DatabaseExecutor, serverIds: readonly string[]): Promise<Set<string>> {
  const keys = new Set<string>();
  if (serverIds.length === 0) return keys;
  const [people, liveAgents] = await Promise.all([
    executor.select({ name: users.name, displayName: users.displayName }).from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(inArray(serverMembers.serverId, [...serverIds])),
    executor.select({ name: agents.name, displayName: agents.displayName }).from(agents)
      .where(and(inArray(agents.serverId, [...serverIds]), isNull(agents.deletedAt))),
  ]);
  for (const row of [...people, ...liveAgents]) {
    for (const name of [row.name, row.displayName]) {
      if (!name?.trim()) continue;
      const nameKeys = imNameCollisionKeys(name);
      keys.add(`a:${nameKeys.a}`);
      keys.add(`b:${nameKeys.b}`);
    }
  }
  return keys;
}

export function collidesWithRaftName(name: string, raftKeys: ReadonlySet<string>): boolean {
  const keys = imNameCollisionKeys(name);
  return raftKeys.has(`a:${keys.a}`) || raftKeys.has(`b:${keys.b}`);
}

/**
 * The label an inbound bridged body writes for a member its author picked in
 * Slack or Feishu (#82 PR2): `@名字`, or `@名字（Slack）` / `@名字（飞书）` when the
 * name looks like a Raft account of any server that sees the channel
 * (`raftKeys`, the largest set: the body is stored once for every face) or a
 * Raft mention would end it early. A marked label is written as Markdown that
 * shows its own characters (outsideNameAsMarkdownText); a bare one holds
 * only letters, digits, `_` and `-` (no `_` at an edge) and needs no escape.
 * The label is only text: the picked member's fact (its id and this place) is
 * what the chip is drawn from, and the label is never read for a Raft mention.
 */
export function imMemberInboundLabel(
  provider: ImMemberMentionProvider,
  name: string,
  raftKeys: ReadonlySet<string> | "unread",
): string | null {
  const written = imMemberWrittenName(name);
  // Nothing of the name left, or a group-ping name: the caller keeps its `+slack:` / `+feishu:` label, never an @.
  if (imMemberNameKey(written) === null) return null;
  const label = formatImMemberMention(provider, written, raftKeys === "unread" || collidesWithRaftName(written, raftKeys));
  // A marked label shows its own characters, a backslash included (so a reader undoing the escapes gets
  // the name back); a bare one holds only letters, digits, `_` and `-`, and needs no escape.
  return label.endsWith("）") ? outsideNameAsMarkdownText(label) : label;
}

/** Writes the labels of picked IM members' names (imMemberInboundLabel), by name. */
export type ImMemberInboundLabeler = (provider: ImMemberMentionProvider, names: readonly string[]) => Promise<Map<string, string>>;

/**
 * How an inbound body for this channel writes picked IM members: the
 * imMemberInboundLabel writer (always on since #84 retired the
 * `im_member_at_mentions_v0` flag); for a name nothing is left of, no label
 * (the body keeps its `+slack:` / `+feishu:` label). Nothing is read until a
 * message picks someone: then the channel (`channelId`, e.g. a thread's
 * parent) and the Raft names, once (PR2 review).
 */
export function imMemberInboundLabeler(
  executor: DatabaseExecutor,
  serverId: string,
  channelId: () => Promise<string>,
): ImMemberInboundLabeler {
  let raftKeys: Promise<Set<string> | "unread"> | null = null;
  return async (provider, names) => {
    if (names.length === 0) return new Map();
    raftKeys ??= (async () => {
      // In a savepoint: a failed read must not fail the message (Tenny #82 review). Then every name is written
      // with its source, as if each looked like a Raft account: never a bare @ that could read as one.
      try {
        return await executor.transaction(async (savepoint) => (
          raftNameCollisionKeys(savepoint, await serversSeeingChannel(savepoint, serverId, await channelId()))
        ));
      } catch {
        return "unread" as const;
      }
    })();
    const keys = await raftKeys;
    return new Map(names.flatMap((name) => {
      const label = imMemberInboundLabel(provider, name, keys);
      return label === null ? [] : [[name, label] as const];
    }));
  };
}

async function activeBindings(
  executor: DatabaseExecutor,
  provider: string,
  serverId: string,
  bindingChannelId: string,
): Promise<BindingRow[]> {
  return executor.select({
    id: externalChannelBindings.id,
    registrationId: externalChannelBindings.registrationId,
    installId: externalChannelBindings.installId,
    connectionEpoch: externalChannelBindings.connectionEpoch,
    bindingEpoch: externalChannelBindings.bindingEpoch,
    providerConversationId: externalChannelBindings.providerConversationId,
  }).from(externalChannelBindings)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .where(and(
      eq(externalChannelBindings.serverId, serverId),
      eq(externalChannelBindings.channelId, bindingChannelId),
      eq(externalChannelBindings.state, "active"),
      sql`${externalAppRegistrations.provider} = ${provider}`,
    ));
}

/** A Slack username, when the projection has one (one word, not the opaque member id). */
function slackUsernames(externalActorId: string, handles: readonly string[]): string[] {
  const opaque = externalActorId.trim().toLocaleLowerCase("en-US");
  return handles.filter((handle) => /^[\p{L}\p{N}._-]{1,80}$/u.test(handle) && handle.trim().toLocaleLowerCase("en-US") !== opaque);
}

function displayNameOf(externalActorId: string, displayName: string): string[] {
  const trimmed = displayName.trim();
  return trimmed && trimmed.toLocaleLowerCase("en-US") !== externalActorId.trim().toLocaleLowerCase("en-US") ? [trimmed] : [];
}

/** The Slack binding's mention context: its install's workspace and the latest matched, unexpired audience revision. */
export async function slackBindingMentionContext(executor: DatabaseExecutor, binding: BindingRow, now: Date) {
  const [install] = await executor.select({ providerAuthorityId: externalAppInstalls.providerAuthorityId })
    .from(externalAppInstalls).where(eq(externalAppInstalls.id, binding.installId)).limit(1);
  if (!install) return null;
  const [snapshot] = await executor.select({ audienceRevision: externalBindingAudienceSnapshots.audienceRevision })
    .from(externalBindingAudienceSnapshots).where(and(
      eq(externalBindingAudienceSnapshots.bindingId, binding.id),
      eq(externalBindingAudienceSnapshots.bindingEpoch, binding.bindingEpoch),
      eq(externalBindingAudienceSnapshots.status, "matched"),
      gt(externalBindingAudienceSnapshots.expiresAt, now),
    )).orderBy(desc(externalBindingAudienceSnapshots.audienceRevision)).limit(1);
  const revision = snapshot?.audienceRevision;
  if (revision === undefined || !Number.isSafeInteger(revision) || revision <= 0) return null;
  return {
    provider: "slack",
    appRegistrationId: binding.registrationId,
    installId: binding.installId,
    workspaceId: install.providerAuthorityId,
    connectionEpoch: binding.connectionEpoch,
    bindingId: binding.id,
    bindingEpoch: binding.bindingEpoch,
    conversationId: binding.providerConversationId,
    memberRevision: revision,
    contextRevision: revision,
  };
}

type SlackMentionContext = NonNullable<Awaited<ReturnType<typeof slackBindingMentionContext>>>;

/** The binding's current Slack members at its audience revision: active, fresh, people. */
async function currentSlackMembers(executor: DatabaseExecutor, context: SlackMentionContext, now: Date): Promise<ImMember[]> {
  const rows = await executor.select({
    projectionId: externalActorProjections.id,
    externalActorId: externalActorProjections.externalActorId,
    displayName: externalActorProjections.displayName,
    handles: externalActorProjections.handles,
  }).from(externalAddressabilityProjections)
    .innerJoin(externalActorProjections, eq(externalActorProjections.id, externalAddressabilityProjections.projectionId))
    .where(and(
      eq(externalAddressabilityProjections.provider, "slack"),
      eq(externalAddressabilityProjections.appRegistrationId, context.appRegistrationId),
      eq(externalAddressabilityProjections.installId, context.installId),
      eq(externalAddressabilityProjections.workspaceId, context.workspaceId),
      eq(externalAddressabilityProjections.connectionEpoch, context.connectionEpoch),
      eq(externalAddressabilityProjections.bindingId, context.bindingId),
      eq(externalAddressabilityProjections.bindingEpoch, context.bindingEpoch),
      eq(externalAddressabilityProjections.conversationId, context.conversationId),
      eq(externalAddressabilityProjections.memberRevision, context.memberRevision),
      eq(externalAddressabilityProjections.contextRevision, context.contextRevision),
      eq(externalAddressabilityProjections.state, "active"),
      gt(externalAddressabilityProjections.expiresAt, now),
      eq(externalActorProjections.actorKind, "human"),
      eq(externalActorProjections.state, "active"),
      eq(externalActorProjections.deactivated, false),
    ));
  return rows.map((row) => ({
    projectionId: row.projectionId,
    uniqueNames: slackUsernames(row.externalActorId, row.handles),
    displayNames: displayNameOf(row.externalActorId, row.displayName),
    displayName: displayNameOf(row.externalActorId, row.displayName)[0] ?? slackUsernames(row.externalActorId, row.handles)[0] ?? "",
  }));
}

/** The binding's current Feishu members: each member's latest row active and fresh, a person, active. */
async function currentFeishuMembers(executor: DatabaseExecutor, binding: BindingRow, now: Date): Promise<ImMember[]> {
  const [install] = await executor.select({ tenantKey: externalAppInstalls.providerAuthorityId })
    .from(externalAppInstalls).where(eq(externalAppInstalls.id, binding.installId)).limit(1);
  if (!install?.tenantKey) return [];
  const rows = await executor.select({
    projectionId: externalAddressabilityProjections.projectionId,
    state: externalAddressabilityProjections.state,
    observedAt: externalAddressabilityProjections.observedAt,
    expiresAt: externalAddressabilityProjections.expiresAt,
  }).from(externalAddressabilityProjections).where(and(
    eq(externalAddressabilityProjections.provider, "feishu"),
    eq(externalAddressabilityProjections.appRegistrationId, binding.registrationId),
    eq(externalAddressabilityProjections.installId, binding.installId),
    eq(externalAddressabilityProjections.workspaceId, install.tenantKey),
    eq(externalAddressabilityProjections.connectionEpoch, binding.connectionEpoch),
    eq(externalAddressabilityProjections.bindingId, binding.id),
    eq(externalAddressabilityProjections.bindingEpoch, binding.bindingEpoch),
    eq(externalAddressabilityProjections.conversationId, binding.providerConversationId),
  )).orderBy(
    externalAddressabilityProjections.projectionId,
    desc(externalAddressabilityProjections.contextRevision),
    desc(externalAddressabilityProjections.id),
  );
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.projectionId)) latest.set(row.projectionId, row);
  const current = [...latest.values()]
    .filter((row) => row.state === "active" && row.observedAt <= now && row.expiresAt > now)
    .map((row) => row.projectionId);
  if (current.length === 0) return [];
  const actors = await executor.select({
    id: externalActorProjections.id,
    externalActorId: externalActorProjections.externalActorId,
    displayName: externalActorProjections.displayName,
  }).from(externalActorProjections).where(and(
    inArray(externalActorProjections.id, current),
    eq(externalActorProjections.provider, "feishu"),
    eq(externalActorProjections.actorKind, "human"),
    eq(externalActorProjections.state, "active"),
    eq(externalActorProjections.deactivated, false),
  ));
  return actors.map((actor) => ({
    projectionId: actor.id,
    uniqueNames: [],
    displayNames: displayNameOf(actor.externalActorId, actor.displayName),
    displayName: displayNameOf(actor.externalActorId, actor.displayName)[0] ?? "",
  }));
}

/** The current members of the channel's one active binding of `provider` (none when it has none, or several). */
async function currentMembers(executor: DatabaseExecutor, provider: ImMemberMentionProvider, serverId: string, bindingChannelId: string, now: Date) {
  const bindings = await activeBindings(executor, provider, serverId, bindingChannelId);
  const binding = bindings.length === 1 ? bindings[0]! : null;
  const slackContext = binding && provider === "slack" ? await slackBindingMentionContext(executor, binding, now) : null;
  const members = !binding
    ? []
    : provider === "slack"
      ? (slackContext ? await currentSlackMembers(executor, slackContext, now) : [])
      : await currentFeishuMembers(executor, binding, now);
  return { binding, slackContext, members };
}

function memberNameKeys(member: ImMemberNameCandidate): string[] {
  return [...member.uniqueNames, ...member.displayNames].flatMap((name) => imMemberNameKey(name) ?? []);
}

/**
 * The name keys (imMemberNameKey) of the current IM members of the channel's
 * binding: what tells a marked label with a space that names a member
 * (`@Bob Smith（Slack）`) from prose that happens to end in a marker.
 */
export async function currentImMemberNameKeys(
  executor: DatabaseExecutor,
  provider: string,
  serverId: string,
  bindingChannelId: string,
  now = new Date(),
): Promise<Set<string>> {
  if (!PROVIDERS.has(provider)) return new Set();
  const { members } = await currentMembers(executor, provider as ImMemberMentionProvider, serverId, bindingChannelId, now);
  return new Set(members.flatMap(memberNameKeys));
}

/** One IM member as `raft channel members` lists it to an agent of the channel (#botiverse-raft-IM-bridge:#85). */
export interface ImMemberDirectoryEntry {
  projectionId: string;
  displayName: string;
  /**
   * The text that calls this member at send (recordImMemberMentionsAtSend):
   * `@名字`, or `@名字（Slack）` / `@名字（飞书）` by the inbound labeler's rule.
   */
  mention: string;
  /** No name of theirs is theirs alone: `mention` calls them only with `--mention external:<id>:<mention>`. */
  sharedName: boolean;
  /** The member's names (display name, Slack username), for a name search. */
  names: string[];
}

export type ImMemberDirectory =
  | { state: "listed"; members: ImMemberDirectoryEntry[] }
  /** The channel has no one active binding of the provider (paused, or two): no `@` reaches anyone there now. */
  | { state: "bridge_inactive" }
  /** Slack's member list for the binding is not current (no matched, unexpired audience revision): no `@` resolves. */
  | { state: "member_list_stale" };

/**
 * The label an agent writes for a member: the inbound labeler's
 * (imMemberInboundLabel), except that a label it writes as a code span (a
 * name holding `www.`) is given plain, since the send reads no `@` in code.
 */
function imMemberDirectoryLabel(provider: ImMemberMentionProvider, name: string, raftKeys: ReadonlySet<string>): string | null {
  const label = imMemberInboundLabel(provider, name, raftKeys);
  if (label === null) return null;
  return label.startsWith("`") ? formatImMemberMention(provider, imMemberWrittenName(name), true) : label;
}

/**
 * The members of the channel's binding of `provider` that an agent's `@` can
 * call, read as the send reads them (currentMembers: current, people only, so
 * no bot and not the bridge's own) and labeled as an inbound body labels them
 * (imMemberInboundLabel, against the Raft names of every server that sees the
 * channel). Each member is written by the first of their names that the
 * send's matcher (matchImMemberName) resolves to them alone; a member with
 * none (two members share every name) is marked `sharedName`. A member whose
 * every name is a group ping or empty can't be called and is left out.
 * The caller checks who may read it (#85, Warden 32680a27).
 */
export async function readImMemberDirectory(
  executor: DatabaseExecutor,
  provider: ImMemberMentionProvider,
  serverId: string,
  bindingChannelId: string,
  now = new Date(),
): Promise<ImMemberDirectory> {
  const { binding, slackContext, members } = await currentMembers(executor, provider, serverId, bindingChannelId, now);
  if (!binding) return { state: "bridge_inactive" };
  if (provider === "slack" && !slackContext) return { state: "member_list_stale" };
  const raftKeys = members.length === 0
    ? new Set<string>()
    : await raftNameCollisionKeys(executor, await serversSeeingChannel(executor, serverId, bindingChannelId));
  const entries = members.flatMap((member): ImMemberDirectoryEntry[] => {
    const names = [...member.displayNames, ...member.uniqueNames];
    const own = names.find((name) => {
      const match = matchImMemberName(name, members);
      return match.kind === "unique" && match.projectionId === member.projectionId;
    });
    const written = own ?? names.find((name) => imMemberNameKey(name) !== null);
    const mention = written === undefined ? null : imMemberDirectoryLabel(provider, written, raftKeys);
    if (mention === null) return [];
    return [{ projectionId: member.projectionId, displayName: member.displayName, mention, sharedName: own === undefined, names }];
  });
  const key = (entry: ImMemberDirectoryEntry) => imMemberWrittenName(entry.displayName || entry.mention).toLocaleLowerCase("en-US");
  entries.sort((left, right) => key(left).localeCompare(key(right), "en-US") || left.projectionId.localeCompare(right.projectionId));
  return { state: "listed", members: entries };
}

export interface RecordImMemberMentionsInput {
  executor: DatabaseExecutor;
  serverId: string;
  messageId: string;
  content: string;
  /** The provider and local pair the outbound send selected (selectOrdinaryMessageOutboundProvider). */
  provider: string;
  bindingChannelId: string;
  /** Lower-cased handles (no `@`) that resolved to a Raft account or agent on this send. */
  raftResolvedHandles: ReadonlySet<string>;
  /** Members this message already has a fact for (a picked structured mention): not recorded twice. */
  alreadyMentionedProjectionIds: ReadonlySet<string>;
  /** Places already taken by a picked structured mention's `@name`. */
  takenRanges?: ReadonlyArray<{ start: number; end: number }>;
  /**
   * Marked labels Raft's own `@handle` reading did not skip (they named no current member when the send
   * read them, maskImMemberMentions): one whose `@handle` reached a Raft account is that mention and
   * nothing else.
   */
  proseMarkedRanges?: ReadonlyArray<{ start: number; end: number }>;
  /**
   * Members the sender bound by id (`--mention external:<id>:<name>`), each to the first label in the text
   * that writes `name`. The id must be a current member of this channel's binding; any other id (unknown,
   * another channel's or server's member, one who left) gets the same answer (Warden #82 point 2).
   */
  picks?: ReadonlyArray<{ id: string; name: string }>;
  now?: Date;
}

export interface RecordImMemberMentionsResult {
  outcomes: ImMemberMentionOutcome[];
  /** Bare `@name`s that became IM mentions: not "unknown handle" for the sender. */
  bareHandlesNotified: string[];
  /** Where each recorded mention is written, as the web draws its chip (`externalMentionSpans`). */
  spans: Array<{ id: string; label: string; start: number; end: number }>;
}

/**
 * Reads the body's `@` mentions of IM members and records a fact for each one
 * that names exactly one current member of this channel's binding. See the
 * module comment for the rules.
 */
export async function recordImMemberMentionsAtSend(input: RecordImMemberMentionsInput): Promise<RecordImMemberMentionsResult> {
  const result: RecordImMemberMentionsResult = { outcomes: [], bareHandlesNotified: [], spans: [] };
  if (!PROVIDERS.has(input.provider)) return result;
  const provider = input.provider as ImMemberMentionProvider;
  const now = input.now ?? new Date();
  const raftResolved = (handle: string) => input.raftResolvedHandles.has(handle.toLocaleLowerCase("en-US"));
  const labels = imMemberMentionLabels(input.content).filter((label) => (
    !(input.takenRanges ?? []).some((range) => label.start < range.end && label.end > range.start)
    && !(label.provider === null && raftResolved(label.name))
    && !((input.proseMarkedRanges ?? []).some((range) => range.start === label.start && range.end === label.end)
      && [...label.label.matchAll(BARE_HANDLE)].some((match) => raftResolved(match[1]!)))
  ));
  // Old-form labels (`+slack:bob`) call no one; each is told once, with what to write instead (#86, Sage).
  const seenOld = new Set<string>();
  const oldLabels = imMemberOldLabels(input.content).filter((label) => {
    if (seenOld.has(label.label) || seenOld.size >= IM_MEMBER_MENTIONS_PER_MESSAGE_MAX) return false;
    seenOld.add(label.label);
    return true;
  });
  if (labels.length === 0 && !input.picks?.length && oldLabels.length === 0) return result;

  // One binding of the selected provider is the bridged conversation; none or several bridge no mention.
  const { binding, slackContext, members } = await currentMembers(input.executor, provider, input.serverId, input.bindingChannelId, now);
  const membersById = new Map(members.map((member) => [member.projectionId, member]));
  // The Raft names are read only once a bare label names a member, at most once a message (Tenny #82 review).
  let raftKeys: Set<string> | null = null;
  const raftNameKeys = async () => raftKeys ??= await raftNameCollisionKeys(
    input.executor,
    await serversSeeingChannel(input.executor, input.serverId, input.bindingChannelId),
  );

  const placed: Array<{ at: number; outcome: ImMemberMentionOutcome }> = [];
  const tell = (label: ImMemberMentionLabel, outcome: ImMemberMentionOutcome) => placed.push({ at: label.start, outcome });
  // The labels the sender bound to a member by id: each pick takes the first label writing its name.
  const boundIdByStart = new Map<number, string>();
  for (const bound of input.picks ?? []) {
    const key = imMemberLabelNameKey(bound.name.trim().replace(/^@/u, "").replace(/[（(][^（）()]*[）)]$/u, ""));
    const label = key === null ? undefined : labels.find((candidate) => (
      !boundIdByStart.has(candidate.start) && imMemberLabelNameKey(candidate.name) === key
    ));
    if (label) boundIdByStart.set(label.start, bound.id);
    else placed.push({ at: Number.MAX_SAFE_INTEGER, outcome: { label: bound.name, status: "not_notified", reason: "label_not_in_message", provider } });
  }
  for (const old of oldLabels) {
    const at = old.start;
    if (old.provider !== provider) {
      placed.push({ at, outcome: { label: old.label, status: "not_notified", reason: "not_bridged_to_provider", provider } });
      continue;
    }
    const match = matchImMemberName(old.name, members);
    placed.push({ at, outcome: {
      label: old.label,
      status: "not_notified",
      reason: "old_label",
      provider,
      ...(match.kind === "unique" ? { write: imMemberOldLabelReplacement(old) } : {}),
    } });
  }
  const picks: Array<{ label: ImMemberMentionLabel; member: ImMember }> = [];
  const pickedIds = new Set<string>();
  for (const label of labels) {
    if (label.provider !== null && label.provider !== provider) {
      tell(label, { label: label.label, status: "not_notified", reason: "not_bridged_to_provider", provider });
      continue;
    }
    const boundId = boundIdByStart.get(label.start);
    // A bound id counts only for a current member who has the name written (else a chip reading "@Bob"
    // could notify Alice); any other id gets the same answer as an unknown one.
    const boundMember = boundId === undefined ? undefined : membersById.get(boundId);
    const match: ImMemberNameMatch = boundId === undefined
      ? matchImMemberName(label.name, members)
      : boundMember && memberNameKeys(boundMember).includes(imMemberLabelNameKey(label.name) ?? "")
        ? { kind: "unique", projectionId: boundId }
        : { kind: "none" };
    if (label.provider === null) {
      // A bare name that fits no member is an ordinary unknown Raft handle: reported as one already.
      if (boundId === undefined && match.kind !== "unique" && match.kind !== "ambiguous") continue;
      if (collidesWithRaftName(label.name, await raftNameKeys())) {
        tell(label, { label: label.label, status: "not_notified", reason: "write_marked_form", provider });
        continue;
      }
    }
    if (match.kind === "ambiguous") {
      tell(label, {
        label: label.label,
        status: "not_notified",
        reason: "ambiguous",
        candidates: match.projectionIds.flatMap((id) => {
          const member = membersById.get(id);
          return member ? [{ projectionId: id, displayName: member.displayName }] : [];
        }),
      });
      continue;
    }
    if (match.kind !== "unique") {
      tell(label, { label: label.label, status: "not_notified", reason: "no_current_member", provider });
      continue;
    }
    const member = membersById.get(match.projectionId)!;
    if (pickedIds.has(member.projectionId) || input.alreadyMentionedProjectionIds.has(member.projectionId)) {
      // The same member again: the first place is the mention, this one is text.
      continue;
    }
    if (pickedIds.size >= IM_MEMBER_MENTIONS_PER_MESSAGE_MAX) {
      tell(label, { label: label.label, status: "not_notified", reason: "per_message_limit", provider });
      continue;
    }
    pickedIds.add(member.projectionId);
    picks.push({ label, member });
  }

  const recorded = new Set<string>();
  if (binding && picks.length > 0 && provider === "slack" && slackContext) {
    for (const pick of picks) {
      // The explicit path never reads the handle; the fact keeps the label as written and its place.
      const resolution = await resolveExternalMentionFromDurableAuthority({
        executor: input.executor,
        rawHandle: "member",
        explicitProjectionId: pick.member.projectionId,
        raftPrincipalCollision: false,
        now,
        context: slackContext,
      });
      if (resolution.kind !== "resolved") continue;
      await insertExternalMentionFact({
        executor: input.executor,
        messageId: input.messageId,
        fact: { ...resolution.fact, handleAtSendTime: pick.label.label, resolutionReason: "unique_dangling_handle" },
        span: { start: pick.label.start, end: pick.label.end },
      });
      recorded.add(pick.member.projectionId);
    }
  } else if (binding && picks.length > 0 && provider === "feishu") {
    const facts = await recordFeishuMentionFacts({
      executor: input.executor,
      serverId: input.serverId,
      messageId: input.messageId,
      content: input.content,
      binding,
      mentions: picks.map((pick) => ({
        id: pick.member.projectionId,
        name: pick.label.label,
        span: { start: pick.label.start, end: pick.label.end },
      })),
      now,
      resolutionReason: "unique_dangling_handle",
    });
    for (const fact of facts) recorded.add(fact.id);
  }

  for (const pick of picks) {
    if (!recorded.has(pick.member.projectionId)) {
      // Rechecked under the binding's locks and no longer current: the same answer as no match (Warden #82 point 2).
      tell(pick.label, { label: pick.label.label, status: "not_notified", reason: "no_current_member", provider });
      continue;
    }
    result.spans.push({ id: pick.member.projectionId, label: pick.label.label, start: pick.label.start, end: pick.label.end });
    tell(pick.label, {
      label: pick.label.label,
      status: "notified",
      provider,
      member: { projectionId: pick.member.projectionId, displayName: pick.member.displayName },
    });
    if (pick.label.provider === null) result.bareHandlesNotified.push(pick.label.name);
  }
  result.outcomes = placed.sort((left, right) => left.at - right.at).map((entry) => entry.outcome);
  return result;
}
