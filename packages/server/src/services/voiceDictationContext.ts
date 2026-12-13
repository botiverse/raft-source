/**
 * Server-side hotwords and ASR context assembly for composer voice dictation
 * (#raft-feature-flag:#24).
 *
 * All clients (Web, Desktop, Mobile) receive the same server-assembled hints:
 * - `hot` (`Record<string, number>`, sent inside holt-live `POST /v1/permits`):
 *   always starts with {@link VOICE_DICTATION_FIXED_GLOSSARY} (never trimmed),
 *   then fills remaining slots up to 100 entries / <= 20 chars / <= 3.5 KiB
 *   UTF-8 JSON with visible conversation terms.
 * - `context` ({@link VoiceDictationContext}, returned in the permit response
 *   for clients to pass verbatim in WS `start.context` until holt-live binds
 *   context directly to the permit): structured `general`, `text` (recent
 *   visible messages loaded through canonical `messageService.listMessages`),
 *   and `terms`. Covers all visible conversation types (local channels, DMs,
 *   joint channels, threads, and task conversations; per artin card `c8e7bcc6`).
 *
 * Renewal caching: after re-checking channel visibility on every call, assembled
 * hints are cached per `(serverId, userId, channelId)` for 60 s so 30 s permit
 * renewals skip repeated DB reads without widening the access window. A hit
 * is served only while every message it quotes is still readable as it was
 * (`cachedMessagesStillReadable`): not deleted or edited since, and not aged
 * past the plan's history cutoff. That is one primary-key read, so it holds
 * on every replica, whichever one the delete or edit went to.
 */
import {
  countCodePoints,
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
  sanitizeVoiceDictationPersonalTermForInjection,
  VOICE_DICTATION_CONTEXT_LIMITS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  VOICE_DICTATION_FIXED_GLOSSARY,
  VOICE_DICTATION_HOTWORD_LIMITS,
  type ServerId,
  type VoiceDictationContext,
  type VoiceDictationContextGeneralItem,
} from "@botiverse/raft-shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { messages, servers, tasks } from "../db/schema";
import { conversionReadChannelPredicate } from "./channelConversionReadScope";
import {
  canUserAccessChannel,
  getChannel,
  getChannelMembers,
  getJointThreadProjectionByLocalThread,
  resolveChannelAccess,
} from "./channelService";
import { listMessages, listMessagesByIds } from "./messageService";
import { getHistoryCutoff } from "./planService";

const UNFINISHED_TASK_STATUSES = ["todo", "in_progress", "in_review"] as const;
const RECENT_MESSAGE_QUERY_LIMIT = 15;
const RECENT_MESSAGE_SNIPPET_MAX_CHARS = 220;
const UNFINISHED_TASK_QUERY_LIMIT = 12;
const CONTEXT_CACHE_TTL_MS = 60_000;
const CONTEXT_CACHE_MAX_ENTRIES = 2_000;

export type DictationContextMember = {
  name?: string | null;
  displayName?: string | null;
};

export type DictationContextMessage = {
  speaker: string;
  content: string;
};

export type BuildVoiceDictationHintsInput = {
  hasConversation?: boolean;
  isDm?: boolean;
  serverName?: string | null;
  channelName?: string | null;
  currentTaskTitle?: string | null;
  unfinishedTaskTitles?: readonly string[];
  members?: readonly DictationContextMember[];
  /** Optional parent/source message anchoring a thread or task conversation. */
  threadRootMessage?: DictationContextMessage | null;
  recentMessages?: readonly DictationContextMessage[];
  /** Optional read-only composer text immediately before the caret (per-request only, NEVER cached). */
  draftBefore?: string;
  /** Optional read-only composer text immediately after the caret/selection (per-request only, NEVER cached). */
  draftAfter?: string;
  /** Optional caller-supplied contact/channel vocabulary hints (per-request only, NEVER cached). */
  contactHints?: readonly string[];
  /** Optional user personal dictionary terms ordered by `updated_at DESC` (per-request only, NEVER cached). */
  personalTerms?: readonly string[];
};

export type BuiltVoiceDictationHints = {
  hot: Record<string, number>;
  context?: VoiceDictationContext;
};

/**
 * Conversation-derived DB inputs cached per `(serverId, userId, channelId)`.
 * Caller-supplied `draftBefore`, `draftAfter`, `contactHints`, and user
 * `personalTerms` are excluded by type and merged per request on every lookup
 * so nothing from a user's unsent draft, contact list, or personal dictionary
 * ever enters `contextCache` and priority order & deletions hold immediately.
 */
type CachedConversationBaseInput = Omit<
  BuildVoiceDictationHintsInput,
  "draftBefore" | "draftAfter" | "contactHints" | "personalTerms"
>;

/** A message the cached `context.text` quotes, as it was read. */
type QuotedMessageVersion = {
  id: string;
  updatedAtMs: number;
  createdAtMs: number;
};

type CachedContextEntry = {
  baseInput: CachedConversationBaseInput;
  quoted: QuotedMessages;
  expiresAtMs: number;
};

/**
 * What the cached hints quote: the messages, and the other channel a task's
 * source message came from (null when none), whose access is re-checked too.
 */
type QuotedMessages = {
  messages: readonly QuotedMessageVersion[];
  otherChannelId: string | null;
};

const contextCache = new Map<string, CachedContextEntry>();

/** Test seam: clear cached conversation dictation hints. */
export function resetVoiceDictationContextCacheForTests(): void {
  contextCache.clear();
}

function getCachedEntry(key: string, nowMs: number): CachedContextEntry | null {
  const entry = contextCache.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    contextCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedBaseInput(
  key: string,
  baseInput: CachedConversationBaseInput,
  quoted: QuotedMessages,
  nowMs: number,
): void {
  if (contextCache.size >= CONTEXT_CACHE_MAX_ENTRIES && !contextCache.has(key)) {
    const oldestKey = contextCache.keys().next().value;
    if (oldestKey !== undefined) contextCache.delete(oldestKey);
  }
  contextCache.set(key, { baseInput, quoted, expiresAtMs: nowMs + CONTEXT_CACHE_TTL_MS });
}

/**
 * Whether every quoted message is still readable as it was cached: present,
 * not deleted, unchanged (`updatedAt`, which every content write bumps), and
 * newer than the plan's history cutoff (as `listMessages` reads), with the
 * task source's other channel still visible to the reader. Otherwise the hints
 * are rebuilt, so a deleted, edited or aged-out message is never sent to the
 * speech service again.
 *
 * `updatedAt` is compared in milliseconds: every writer sets it from a JS Date
 * (the two edit writers keep it strictly increasing). A writer that set it in
 * SQL within the same millisecond would need a finer comparison.
 */
async function cachedMessagesStillReadable(
  quoted: QuotedMessages,
  reader: { userId: string; serverId: ServerId; plan: Promise<Parameters<typeof getHistoryCutoff>[0]> | Parameters<typeof getHistoryCutoff>[0] },
): Promise<boolean> {
  if (quoted.messages.length === 0 && !quoted.otherChannelId) return true;
  const [historyCutoff, rows, otherChannelVisible] = await Promise.all([
    Promise.resolve(reader.plan).then((plan) => getHistoryCutoff(plan)),
    quoted.messages.length === 0 ? Promise.resolve([]) : getDb()
      .select({ id: messages.id, updatedAt: messages.updatedAt, deletedAt: messages.deletedAt })
      .from(messages)
      .where(inArray(messages.id, quoted.messages.map((message) => message.id))),
    quoted.otherChannelId ? canUserAccessChannel(quoted.otherChannelId, reader.userId, reader.serverId) : Promise.resolve(true),
  ]);
  if (!otherChannelVisible) return false;
  if (historyCutoff && quoted.messages.some((message) => message.createdAtMs <= historyCutoff.getTime())) return false;
  if (rows.length !== quoted.messages.length) return false;
  const now = new Map(rows.map((row) => [row.id, row]));
  return quoted.messages.every((message) => {
    const row = now.get(message.id);
    return row !== undefined && row.deletedAt === null && row.updatedAt.getTime() === message.updatedAtMs;
  });
}

function cleanSingleLine(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim();
}

function truncateText(raw: string, maxCodePoints: number): string {
  const cps = Array.from(raw);
  if (cps.length <= maxCodePoints) return raw;
  return cps.slice(0, maxCodePoints).join("").trimEnd();
}

/** True when a term is long enough to be a useful ASR hint (skip 1-char ASCII noise). */
function isUsefulTerm(term: string, maxCodePoints: number): boolean {
  const cpLen = countCodePoints(term);
  if (cpLen === 0 || cpLen > maxCodePoints) return false;
  if (cpLen === 1 && /^[\x00-\x7f]$/.test(term)) return false;
  return true;
}

/** Extract concise <= 20-char hotword candidates from a task title. */
function extractTaskHotwords(title: string): string[] {
  const cleaned = cleanSingleLine(title);
  if (!cleaned) return [];
  const maxLen = VOICE_DICTATION_HOTWORD_LIMITS.maxLength;
  if (cleaned.length <= maxLen) return [cleaned];
  const out: string[] = [];
  const segments = cleaned.split(/[\s,，。.:：;；/\\|()（）[\]【】<>《》"'`?!？！—–-]+/);
  for (const seg of segments) {
    const token = seg.trim();
    if (!token || /^#?\d+$/.test(token)) continue;
    if (isUsefulTerm(token, maxLen)) out.push(token);
  }
  return out;
}

function normalizePersonalTerms(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const cleaned = sanitizeVoiceDictationPersonalTermForInjection(entry);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * Pure assembly of `permit.hot` and `start.context` under all holt-live limits.
 * Fixed glossary entries are always inserted first and never evicted.
 * User personal dictionary entries are sanitized defense-in-depth and injected
 * within their approved budget (`<= 40` hot `<= 20` cp weight 4 after active
 * speakers/channel name weight 5; `<= 80` context.terms `<= 60` cp).
 */
export function buildVoiceDictationHints(input: BuildVoiceDictationHintsInput): BuiltVoiceDictationHints {
  const hot: Record<string, number> = {};
  const hotSeen = new Set<string>();
  let hotCount = 0;

  const tryAddHot = (raw: string | null | undefined, weight: number, fixed = false): boolean => {
    const cleaned = cleanSingleLine(raw);
    if (!isUsefulTerm(cleaned, VOICE_DICTATION_HOTWORD_LIMITS.maxLength)) return false;
    if (countCodePoints(cleaned) > VOICE_DICTATION_HOTWORD_LIMITS.maxLength) return false;
    const key = cleaned.toLowerCase();
    if (hotSeen.has(key)) return false;
    if (!fixed && hotCount >= VOICE_DICTATION_HOTWORD_LIMITS.maxCount) return false;

    Object.defineProperty(hot, cleaned, {
      value: weight,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (!fixed && Buffer.byteLength(JSON.stringify(hot), "utf8") > VOICE_DICTATION_HOTWORD_LIMITS.maxBytes) {
      delete hot[cleaned];
      return false;
    }
    hotSeen.add(key);
    hotCount += 1;
    return true;
  };

  const draftBefore = normalizeVoiceDictationDraftBefore(input.draftBefore);
  const draftAfter = normalizeVoiceDictationDraftAfter(input.draftAfter);
  const contactHints = normalizeVoiceDictationContactHints(input.contactHints);
  const personalTerms = normalizePersonalTerms(input.personalTerms);

  // 1. Fixed Raft glossary (never trimmed).
  for (const term of VOICE_DICTATION_FIXED_GLOSSARY) {
    tryAddHot(term, 4, true);
  }

  const terms: string[] = [];
  const termSeen = new Set<string>();
  const pushTerm = (raw: string | null | undefined): boolean => {
    if (terms.length >= VOICE_DICTATION_CONTEXT_LIMITS.maxTerms) return false;
    const cleaned = truncateText(cleanSingleLine(raw), VOICE_DICTATION_CONTEXT_LIMITS.maxTermLength);
    if (!isUsefulTerm(cleaned, VOICE_DICTATION_CONTEXT_LIMITS.maxTermLength)) return false;
    if (countCodePoints(cleaned) > VOICE_DICTATION_CONTEXT_LIMITS.maxTermLength) return false;
    const key = cleaned.toLowerCase();
    if (termSeen.has(key)) return false;
    termSeen.add(key);
    terms.push(cleaned);
    return true;
  };

  const addPersonalHotwords = () => {
    let added = 0;
    for (const term of personalTerms) {
      if (added >= VOICE_DICTATION_DICTIONARY_LIMITS.maxInjectedHot) break;
      if (countCodePoints(term) > VOICE_DICTATION_DICTIONARY_LIMITS.hotwordMaxCodePoints) continue;
      if (tryAddHot(term, 4)) added += 1;
    }
  };

  const addPersonalContextTerms = () => {
    let added = 0;
    for (const term of personalTerms) {
      if (added >= VOICE_DICTATION_DICTIONARY_LIMITS.maxInjectedTerms) break;
      if (countCodePoints(term) > VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints) continue;
      if (pushTerm(term)) added += 1;
    }
  };

  if (!input.hasConversation) {
    addPersonalHotwords();
    if (contactHints) {
      for (const hint of contactHints) {
        tryAddHot(hint, 4);
      }
    }
    if (personalTerms.length > 0 || contactHints) {
      for (const fixed of VOICE_DICTATION_FIXED_GLOSSARY) pushTerm(fixed);
      addPersonalContextTerms();
      for (const hint of contactHints ?? []) pushTerm(hint);
    }
    const globalContext: VoiceDictationContext = {
      ...(terms.length > 0 ? { terms } : {}),
      ...(draftBefore ? { draft_before: draftBefore } : {}),
      ...(draftAfter ? { draft_after: draftAfter } : {}),
      ...(contactHints ? { contact_hints: contactHints } : {}),
    };
    return {
      hot,
      ...(Object.keys(globalContext).length > 0 ? { context: globalContext } : {}),
    };
  }

  // 2. Active conversation speakers & channel name (weight 5, highest priority).
  const speakerFreq = new Map<string, { label: string; count: number }>();
  const countSpeaker = (msg: DictationContextMessage | null | undefined) => {
    const label = cleanSingleLine(msg?.speaker);
    if (!label) return;
    const key = label.toLowerCase();
    const prev = speakerFreq.get(key);
    speakerFreq.set(key, { label: prev?.label ?? label, count: (prev?.count ?? 0) + 1 });
  };
  countSpeaker(input.threadRootMessage);
  for (const msg of input.recentMessages ?? []) {
    countSpeaker(msg);
  }
  const rankedSpeakers = [...speakerFreq.values()].sort((a, b) => b.count - a.count);
  for (const s of rankedSpeakers) {
    tryAddHot(s.label, 5);
  }

  const channelLabel = cleanSingleLine(input.channelName).replace(/^#+/, "");
  if (channelLabel && !input.isDm) {
    tryAddHot(channelLabel, 5);
  }

  // 3. User personal dictionary (up to 40 <= 20 cp entries, weight 4, after
  //    active speakers/channel name and alongside fixed glossary; ahead of
  //    server/tasks/contactHints/roster).
  addPersonalHotwords();

  if (input.serverName) {
    tryAddHot(input.serverName, 4);
  }

  // Prioritize active/unfinished task titles ahead of caller contact hints and the
  // full channel roster so large channels never evict task domain vocabulary.
  if (input.currentTaskTitle) {
    for (const token of extractTaskHotwords(input.currentTaskTitle)) {
      tryAddHot(token, 4);
    }
  }
  for (const title of input.unfinishedTaskTitles ?? []) {
    for (const token of extractTaskHotwords(title)) {
      tryAddHot(token, 3);
    }
  }

  // 4. Caller-supplied local contact hints (vocabulary only; ahead of remaining channel members).
  for (const hint of contactHints ?? []) {
    tryAddHot(hint, 4);
  }

  // 5. Remaining channel members.
  for (const member of input.members ?? []) {
    tryAddHot(member.displayName, 4);
    tryAddHot(member.name, 4);
  }

  // Structured `context` for holt-live `start.context` (`general`, `text`, `terms`, `draft_before`, `contact_hints`).
  const general: VoiceDictationContextGeneralItem[] = [];
  const pushGeneral = (key: string, value: string | null | undefined) => {
    if (general.length >= VOICE_DICTATION_CONTEXT_LIMITS.maxGeneral) return;
    const k = truncateText(cleanSingleLine(key), VOICE_DICTATION_CONTEXT_LIMITS.maxGeneralKeyLength);
    const v = truncateText(cleanSingleLine(value), VOICE_DICTATION_CONTEXT_LIMITS.maxGeneralValueLength);
    if (!k || !v) return;
    general.push({ key: k, value: v });
  };

  pushGeneral("server", input.serverName);
  if (input.isDm) {
    pushGeneral("conversation", "DM");
  } else if (channelLabel) {
    pushGeneral("channel", `#${channelLabel}`);
  }
  pushGeneral("current_task", input.currentTaskTitle);
  for (const title of input.unfinishedTaskTitles ?? []) {
    if (input.currentTaskTitle && cleanSingleLine(title) === cleanSingleLine(input.currentTaskTitle)) continue;
    pushGeneral("task", title);
  }

  // Recent messages formatted chronologically, reserving space for the thread/task
  // root message when present and filling the remaining 2000-char budget with the newest lines.
  const formatMessageLine = (msg: DictationContextMessage | null | undefined): string | null => {
    if (!msg) return null;
    const content = truncateText(cleanSingleLine(msg.content), RECENT_MESSAGE_SNIPPET_MAX_CHARS);
    if (!content) return null;
    const speaker = truncateText(cleanSingleLine(msg.speaker) || "member", 40);
    return `${speaker}: ${content}`;
  };

  const maxTextLength = VOICE_DICTATION_CONTEXT_LIMITS.maxTextLength;
  const rawRootLine = formatMessageLine(input.threadRootMessage);
  const rootLine = rawRootLine && rawRootLine.length <= maxTextLength ? rawRootLine : null;
  const formattedLines: string[] = [];
  for (const msg of input.recentMessages ?? []) {
    const line = formatMessageLine(msg);
    if (line) formattedLines.push(line);
  }
  const keptLines: string[] = [];
  let textLen = rootLine ? rootLine.length : 0;
  for (let i = formattedLines.length - 1; i >= 0; i -= 1) {
    const line = formattedLines[i]!;
    const added = line.length + (textLen > 0 ? 1 : 0);
    if (textLen + added > maxTextLength) break;
    keptLines.unshift(line);
    textLen += added;
  }
  if (rootLine) {
    keptLines.unshift(rootLine);
  }
  const text = keptLines.length > 0 ? keptLines.join("\n") : undefined;

  // `context.terms` allows up to 150 entries, each <= 60 chars.
  // Priority: 1) fixed glossary, 2) recent speakers & channel name,
  // 3) personal dictionary (up to 80 <= 60 cp entries),
  // 4) server / tasks, 5) caller contactHints, 6) remaining channel members.
  for (const fixed of VOICE_DICTATION_FIXED_GLOSSARY) pushTerm(fixed);
  for (const s of rankedSpeakers) pushTerm(s.label);
  if (channelLabel && !input.isDm) pushTerm(channelLabel);
  addPersonalContextTerms();
  pushTerm(input.serverName);
  pushTerm(input.currentTaskTitle);
  for (const title of input.unfinishedTaskTitles ?? []) pushTerm(title);
  for (const hint of contactHints ?? []) pushTerm(hint);
  for (const member of input.members ?? []) {
    pushTerm(member.displayName);
    pushTerm(member.name);
  }

  const context: VoiceDictationContext = {
    ...(general.length > 0 ? { general } : {}),
    ...(text ? { text } : {}),
    ...(terms.length > 0 ? { terms } : {}),
    ...(draftBefore ? { draft_before: draftBefore } : {}),
    ...(draftAfter ? { draft_after: draftAfter } : {}),
    ...(contactHints ? { contact_hints: contactHints } : {}),
  };

  return {
    hot,
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

export type LoadedVoiceDictationHints = BuiltVoiceDictationHints & {
  scope: "global" | "conversation" | "denied";
  cached?: boolean;
};

/**
 * Resolve visibility and load conversation hints for `channelId`.
 * Always re-checks `canUserAccessChannel` before serving cached hints so
 * revoked permissions take effect immediately. Caller-supplied `draftBefore`,
 * `draftAfter`, and `contactHints` are merged per request after cache lookup
 * and never stored in `contextCache`.
 */
export async function loadVoiceDictationHints(input: {
  serverId: ServerId;
  userId: string;
  channelId?: string;
  draftBefore?: string;
  draftAfter?: string;
  contactHints?: readonly string[];
  personalTerms?: readonly string[] | Promise<readonly string[]>;
  plan: Parameters<typeof getHistoryCutoff>[0] | Promise<Parameters<typeof getHistoryCutoff>[0]>;
  nowMs?: number;
}): Promise<LoadedVoiceDictationHints> {
  const callerDraftBefore = normalizeVoiceDictationDraftBefore(input.draftBefore);
  const callerDraftAfter = normalizeVoiceDictationDraftAfter(input.draftAfter);
  const callerContactHints = normalizeVoiceDictationContactHints(input.contactHints);
  const personalTermsPromise = input.personalTerms !== undefined
    ? Promise.resolve(input.personalTerms)
    : Promise.resolve<readonly string[]>([]);
  const buildCallerHints = async (): Promise<
    Pick<BuildVoiceDictationHintsInput, "draftBefore" | "draftAfter" | "contactHints" | "personalTerms">
  > => {
    const resolvedPersonalTerms = await personalTermsPromise;
    return {
      ...(callerDraftBefore ? { draftBefore: callerDraftBefore } : {}),
      ...(callerDraftAfter ? { draftAfter: callerDraftAfter } : {}),
      ...(callerContactHints ? { contactHints: callerContactHints } : {}),
      ...(resolvedPersonalTerms.length > 0 ? { personalTerms: resolvedPersonalTerms } : {}),
    };
  };

  if (!input.channelId) {
    return { ...buildVoiceDictationHints({ hasConversation: false, ...(await buildCallerHints()) }), scope: "global" };
  }

  const channel = await getChannel(input.channelId);
  if (!channel || channel.serverId !== input.serverId) {
    return { ...buildVoiceDictationHints({ hasConversation: false, ...(await buildCallerHints()) }), scope: "denied" };
  }
  const allowed = await canUserAccessChannel(input.channelId, input.userId, input.serverId);
  if (!allowed) {
    return { ...buildVoiceDictationHints({ hasConversation: false, ...(await buildCallerHints()) }), scope: "denied" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const cacheKey = `${input.serverId}:${input.userId}:${input.channelId}`;
  const cached = getCachedEntry(cacheKey, nowMs);
  if (cached) {
    if (await cachedMessagesStillReadable(cached.quoted, input)) {
      return {
        ...buildVoiceDictationHints({ ...cached.baseInput, ...(await buildCallerHints()) }),
        scope: "conversation",
        cached: true,
      };
    }
    contextCache.delete(cacheKey);
  }

  const db = getDb();
  const messageReadOpts = {
    attachmentCommentViewerUserId: input.userId,
    forwardedBundleViewerUserId: input.userId,
    viewerServerId: input.serverId,
  };
  const isSubConversation = channel.type === "thread" || channel.type === "task";
  const resolvedJoint = channel.type === "joint"
    ? await resolveChannelAccess({ serverId: input.serverId, channelId: channel.id })
    : null;
  const jointThreadProjection = isSubConversation
    ? await getJointThreadProjectionByLocalThread(channel.id, input.serverId)
    : null;
  const storageChannelId = resolvedJoint?.kind === "joint"
    ? resolvedJoint.canonicalChannelId
    : jointThreadProjection?.canonicalThreadChannelId ?? channel.id;

  // Determine the parent/surface channel for channel type, name & unfinished tasks.
  // For local threads, load the parent message once via listMessagesByIds so we get both
  // its parent channelId and its enriched content/sender for thread-root context.
  let surfaceChannel = channel;
  let localThreadRootRow: Awaited<ReturnType<typeof listMessagesByIds>>[number] | null = null;
  let jointThreadRootMessageId: string | null = null;
  if (channel.type === "task" && channel.parentChannelId) {
    surfaceChannel = (await getChannel(channel.parentChannelId)) ?? channel;
  } else if (channel.type === "thread") {
    if (jointThreadProjection) {
      surfaceChannel = (await getChannel(jointThreadProjection.localParentChannelId)) ?? channel;
      jointThreadRootMessageId = jointThreadProjection.canonicalParentMessageId ?? null;
    } else if (channel.parentMessageId) {
      const [parentMsg] = await listMessagesByIds([channel.parentMessageId], messageReadOpts);
      if (parentMsg) {
        localThreadRootRow = parentMsg;
        surfaceChannel = (await getChannel(parentMsg.channelId)) ?? channel;
      }
    }
  }

  const surfaceJoint = surfaceChannel.type === "joint"
    ? await resolveChannelAccess({ serverId: input.serverId, channelId: surfaceChannel.id })
    : null;
  const taskScopeChannelId = surfaceJoint?.kind === "joint"
    ? surfaceJoint.canonicalChannelId
    : surfaceChannel.id;

  const historyCutoff = getHistoryCutoff(await input.plan);

  const [serverRow, members, historyMessages, unfinishedTaskRows, currentTaskRow, jointThreadRootRow] = await Promise.all([
    db
      .select({ name: servers.name })
      .from(servers)
      .where(eq(servers.id, input.serverId))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    getChannelMembers(channel.id),
    // Use the exact canonical history-read path behind GET /api/messages/channel/:channelId
    // so visibility, historyCutoff, conversion scope, and sender resolution stay single-source.
    listMessages(storageChannelId, RECENT_MESSAGE_QUERY_LIMIT, undefined, undefined, historyCutoff, messageReadOpts),
    db
      .select({ title: tasks.title })
      .from(tasks)
      .where(and(
        conversionReadChannelPredicate(tasks.channelId, taskScopeChannelId),
        inArray(tasks.status, [...UNFINISHED_TASK_STATUSES]),
      ))
      .orderBy(desc(sql`COALESCE(${tasks.lastActivityAt}, ${tasks.updatedAt})`))
      .limit(UNFINISHED_TASK_QUERY_LIMIT),
    channel.type === "task" && channel.taskId
      ? db
          .select({ title: tasks.title, sourceMessageId: tasks.sourceMessageId })
          .from(tasks)
          .where(eq(tasks.id, channel.taskId))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    jointThreadRootMessageId
      ? listMessagesByIds([jointThreadRootMessageId], messageReadOpts).then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  const isEligibleContextMessage = (
    msg: { messageType: string; deletedAt: Date | null; agentOnly: boolean; createdAt: Date },
  ): boolean => {
    if (msg.messageType !== "chat" || msg.deletedAt || msg.agentOnly) return false;
    if (historyCutoff && msg.createdAt <= historyCutoff) return false;
    return true;
  };

  const toContextMessage = (
    msg: { senderName?: string | null; senderHandle?: string | null; content: string },
  ): DictationContextMessage => ({
    speaker: cleanSingleLine(msg.senderName) || cleanSingleLine(msg.senderHandle) || "member",
    content: msg.content,
  });

  const quotedVersionOf = (msg: { id: string; updatedAt: Date; createdAt: Date }): QuotedMessageVersion => (
    { id: msg.id, updatedAtMs: msg.updatedAt.getTime(), createdAtMs: msg.createdAt.getTime() }
  );

  const historyMessageIds = new Set<string>();
  const recentMessages: DictationContextMessage[] = [];
  const quoted: QuotedMessageVersion[] = [];
  for (const msg of historyMessages) {
    historyMessageIds.add(msg.id);
    if (!isEligibleContextMessage(msg)) continue;
    recentMessages.push(toContextMessage(msg));
    quoted.push(quotedVersionOf(msg));
  }

  // Include the thread root message (or task source message) when visible and within
  // the caller's plan history cutoff so new/short threads keep their anchor topic.
  let rootRow: Awaited<ReturnType<typeof listMessagesByIds>>[number] | null = null;
  let rootOtherChannelId: string | null = null;
  if (channel.type === "thread") {
    rootRow = localThreadRootRow ?? jointThreadRootRow;
  } else if (channel.type === "task" && currentTaskRow?.sourceMessageId) {
    const [sourceMsg] = await listMessagesByIds([currentTaskRow.sourceMessageId], messageReadOpts);
    if (sourceMsg) {
      const sourceVisible = sourceMsg.channelId === taskScopeChannelId
        || await canUserAccessChannel(sourceMsg.channelId, input.userId, input.serverId);
      if (sourceVisible) {
        rootRow = sourceMsg;
        if (sourceMsg.channelId !== taskScopeChannelId) rootOtherChannelId = sourceMsg.channelId;
      }
    }
  }
  const threadRootMessage = rootRow && !historyMessageIds.has(rootRow.id) && isEligibleContextMessage(rootRow)
    ? toContextMessage(rootRow)
    : undefined;
  if (rootRow && threadRootMessage) quoted.push(quotedVersionOf(rootRow));
  const otherChannelId = threadRootMessage ? rootOtherChannelId : null;

  const baseInput: CachedConversationBaseInput = {
    hasConversation: true,
    isDm: surfaceChannel.type === "dm",
    serverName: serverRow?.name ?? null,
    channelName: surfaceChannel.name,
    currentTaskTitle: currentTaskRow?.title ?? null,
    unfinishedTaskTitles: unfinishedTaskRows.map((t) => t.title),
    members: [
      ...members.agents.map((a) => ({ name: a.name, displayName: a.displayName })),
      ...members.humans.map((h) => ({ name: h.name, displayName: h.displayName })),
    ],
    threadRootMessage,
    recentMessages,
  };

  setCachedBaseInput(cacheKey, baseInput, { messages: quoted, otherChannelId }, nowMs);
  const built = buildVoiceDictationHints({ ...baseInput, ...(await buildCallerHints()) });
  return { ...built, scope: "conversation" };
}
