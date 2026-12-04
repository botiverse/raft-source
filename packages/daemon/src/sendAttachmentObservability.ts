// `#oar-raft:#57`: daemon-side observability for RFC 072 `send_attachment`
// fallbacks shown after `raft message send` on runtimes that do not report
// context compaction (`attachOnEverySend`).
//
// Why this lives in the daemon credential proxy rather than a per-send CLI
// trace file:
// 1. `transportTrace.ts` creates one `daemon-trace-cli-transport-*` file per
//    CLI process; the sink caps that family at 64 files and the uploader drains
//    ~19/5min, so per-send CLI spans would evict transport-error and draft
//    spans on active hosts. Emitting on the daemon's Tracer writes into the
//    5 MiB rotating trace file instead (zero extra files).
// 2. The proxy sees the TRUE merged seen frontier sent to the server: CLI
//    SQLite ledger (`seenUpToSeq` / `seenExactSeqs`) PLUS daemon-delivered
//    wake/Focus seqs (`agent.seenSeqsByTarget` on OAR; `inboxCoordinator` on
//    legacy). Classifying only against the CLI ledger would falsely mark
//    daemon-delivered wake messages as "unseen".
//
// Counts and closed classifications only — never message text or raw targets.
import type { TraceContext, Tracer } from "@botiverse/raft-shared";

export type SendAttachmentTargetKind = "channel" | "dm" | "thread" | "task" | "unknown";

/** The merged seen frontier attested on a forwarded send request. */
export interface SendAttachmentFrontier {
  seenUpToSeq?: number;
  seenExactSeqs: readonly number[];
}

interface StoredSentFrontier extends SendAttachmentFrontier {
  target: string;
  recordedAtMs: number;
}

const MAX_RECENT_SENT_FRONTIERS = 16;
const RECENT_SENT_FRONTIER_TTL_MS = 30_000;

/**
 * Small bounded correlation map per proxy registration: remembers the merged
 * seen frontier of recently committed sends (`messageId -> frontier`) so an
 * immediate `GET /internal/agent-api/history?consume=false&before=<messageId>`
 * from `fetchSendAttachment` can be classified without buffering normal reads.
 */
export class RecentSentFrontierStore {
  private readonly entries = new Map<string, StoredSentFrontier>();

  constructor(private readonly nowMs: () => number = Date.now) {}

  record(messageId: string, target: string, frontier: SendAttachmentFrontier): void {
    const id = messageId.trim();
    if (!id) return;
    const now = this.nowMs();
    this.pruneExpired(now);
    this.entries.delete(id);
    this.entries.set(id, {
      target,
      seenUpToSeq: frontier.seenUpToSeq,
      seenExactSeqs: [...frontier.seenExactSeqs],
      recordedAtMs: now,
    });
    while (this.entries.size > MAX_RECENT_SENT_FRONTIERS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(messageId: string): boolean {
    const id = messageId.trim();
    if (!id) return false;
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (this.nowMs() - entry.recordedAtMs > RECENT_SENT_FRONTIER_TTL_MS) {
      this.entries.delete(id);
      return false;
    }
    return true;
  }

  take(messageId: string): StoredSentFrontier | null {
    const id = messageId.trim();
    if (!id) return null;
    const entry = this.entries.get(id);
    if (!entry) return null;
    this.entries.delete(id);
    if (this.nowMs() - entry.recordedAtMs > RECENT_SENT_FRONTIER_TTL_MS) return null;
    return entry;
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.recordedAtMs > RECENT_SENT_FRONTIER_TTL_MS) this.entries.delete(id);
    }
  }
}

export function extractSendFrontierFromBody(body: Record<string, unknown>): SendAttachmentFrontier {
  const seenUpToSeq = typeof body.seenUpToSeq === "number" && Number.isFinite(body.seenUpToSeq)
    ? Math.max(0, Math.floor(body.seenUpToSeq))
    : undefined;
  const rawExact = Array.isArray(body.seenExactSeqs) ? body.seenExactSeqs : [];
  const seenExactSeqs = rawExact.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return { seenUpToSeq, seenExactSeqs };
}

export function isSendAttachmentHistoryRequest(
  targetUrl: URL,
  store: RecentSentFrontierStore | undefined,
): boolean {
  if (!store) return false;
  if (targetUrl.pathname !== "/internal/agent-api/history") return false;
  if (targetUrl.searchParams.get("consume") !== "false") return false;
  const before = targetUrl.searchParams.get("before")?.trim();
  return Boolean(before && store.has(before));
}

export function classifySendAttachmentTargetKind(target: string): SendAttachmentTargetKind {
  const trimmed = target.trim();
  if (!trimmed) return "unknown";
  if (/^(?:#[^:]+|dm:@[^:]+|lounge:@[^:]+):#\d+$/.test(trimmed)) return "task";
  if (/^(?:#[^:]+|dm:@[^:]+|lounge:@[^:]+):[^:]+$/.test(trimmed)) return "thread";
  if (trimmed.startsWith("dm:")) return "dm";
  // An Agent Lounge is a channel addressed by its agent.
  if (trimmed.startsWith("#") || trimmed.startsWith("lounge:@")) return "channel";
  return "unknown";
}

export interface SendAttachmentMessageRow {
  seq?: unknown;
  /** `/internal/agent-api/history` returns Drizzle camelCase `senderId` / `senderType`; accept snake_case too. */
  senderId?: unknown;
  sender_id?: unknown;
  senderType?: unknown;
  sender_type?: unknown;
}

export interface SendAttachmentWindowBreakdown {
  attachedMessageCount: number;
  ownMessageCount: number;
  alreadySeenMessageCount: number;
  unseenMessageCount: number;
  unknownSeqMessageCount: number;
  /** True when every attached message was either already seen (CLI/daemon frontier) or sent by this agent itself. */
  allMessagesKnown: boolean;
}

function isOwnAgentMessage(msg: SendAttachmentMessageRow, agentId: string): boolean {
  const senderId = typeof msg.senderId === "string"
    ? msg.senderId
    : typeof msg.sender_id === "string"
      ? msg.sender_id
      : undefined;
  if (senderId !== agentId) return false;
  const senderType = typeof msg.senderType === "string"
    ? msg.senderType
    : typeof msg.sender_type === "string"
      ? msg.sender_type
      : undefined;
  return senderType === undefined || senderType === "agent";
}

export function classifySendAttachmentWindow(
  messages: readonly SendAttachmentMessageRow[],
  agentId: string,
  frontier: SendAttachmentFrontier,
): SendAttachmentWindowBreakdown {
  const exact = frontier.seenExactSeqs.length > 0 ? new Set(frontier.seenExactSeqs) : null;
  let ownMessageCount = 0;
  let alreadySeenMessageCount = 0;
  let unseenMessageCount = 0;
  let unknownSeqMessageCount = 0;

  for (const msg of messages) {
    if (isOwnAgentMessage(msg, agentId)) {
      ownMessageCount += 1;
      continue;
    }
    if (typeof msg.seq !== "number" || !Number.isFinite(msg.seq)) {
      unknownSeqMessageCount += 1;
      continue;
    }
    if ((frontier.seenUpToSeq !== undefined && msg.seq <= frontier.seenUpToSeq) || exact?.has(msg.seq)) {
      alreadySeenMessageCount += 1;
    } else {
      unseenMessageCount += 1;
    }
  }

  const attachedMessageCount = messages.length;
  return {
    attachedMessageCount,
    ownMessageCount,
    alreadySeenMessageCount,
    unseenMessageCount,
    unknownSeqMessageCount,
    allMessagesKnown: attachedMessageCount > 0 && unseenMessageCount === 0 && unknownSeqMessageCount === 0,
  };
}

function hasRenderableChannelCard(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  return (raw as { archived?: unknown }).archived !== true;
}

function hasRenderablePeerCard(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const card = raw as { description?: unknown; timezone?: unknown };
  const hasDesc = typeof card.description === "string" && card.description.trim().length > 0;
  const hasTz = typeof card.timezone === "string" && card.timezone.trim().length > 0;
  return hasDesc || hasTz;
}

export function observeSendAttachmentHistoryResponse(input: {
  tracer: Tracer;
  parent?: TraceContext | null;
  agentId: string;
  launchId: string | null;
  runtime: string | null;
  host: "oar" | "legacy";
  frontier: StoredSentFrontier;
  targetUrl: URL;
  responseText: string;
}): boolean {
  let parsed: {
    messages?: unknown;
    channel_card?: unknown;
    peer_card?: unknown;
  };
  try {
    parsed = JSON.parse(input.responseText) as typeof parsed;
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;

  const rawMessages = Array.isArray(parsed.messages)
    ? parsed.messages.filter((row): row is SendAttachmentMessageRow => Boolean(row && typeof row === "object"))
    : [];
  const hasChannelCard = hasRenderableChannelCard(parsed.channel_card);
  const hasPeerCard = hasRenderablePeerCard(parsed.peer_card);
  // Matches `renderSendAttachment`: emits nothing when neither cards nor messages exist.
  if (!hasChannelCard && !hasPeerCard && rawMessages.length === 0) return false;

  const breakdown = classifySendAttachmentWindow(rawMessages, input.agentId, input.frontier);
  const targetForKind = input.targetUrl.searchParams.get("channel")?.trim() || input.frontier.target;
  input.tracer.emitEvent("daemon.send_attachment.observed", {
    surface: "daemon",
    parent: input.parent ?? null,
    attrs: {
      agentId: input.agentId,
      ...(input.launchId ? { launchId: input.launchId } : {}),
      ...(input.runtime ? { runtime: input.runtime } : {}),
      host: input.host,
      target_kind: classifySendAttachmentTargetKind(targetForKind),
      attached_message_count: breakdown.attachedMessageCount,
      own_message_count: breakdown.ownMessageCount,
      already_seen_message_count: breakdown.alreadySeenMessageCount,
      unseen_message_count: breakdown.unseenMessageCount,
      unknown_seq_message_count: breakdown.unknownSeqMessageCount,
      all_messages_known: breakdown.allMessagesKnown,
      has_seen_cursor: input.frontier.seenUpToSeq !== undefined || input.frontier.seenExactSeqs.length > 0,
      has_channel_card: hasChannelCard,
      has_peer_card: hasPeerCard,
    },
  });
  return true;
}
