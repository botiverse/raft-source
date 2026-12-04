import { clearTimeout as clearNodeTimeout, setTimeout as scheduleNodeTimeout } from "node:timers";
import { OutstandingNoticeHold } from "./outstandingNoticeHold";

/**
 * Derived dedup-key for a busy stdin inbox notice: the sorted set of
 * seq (preferred) / message_id identities of the messages projected into the
 * notice. NOT a count and NOT a (count, first, latest) summary — those collide
 * on the over-suppress case (read-one + new-one keeps the count but changes the
 * set). The key is recomputed from the current unread-set on every send, so a
 * stale key can only ever cause one extra notice (safe), never swallow one.
 *
 * Returns "" when no message carries a usable identity; callers treat an empty
 * key as "do not dedup" (fail toward sending).
 */
export type InboxNoticeIdentityMessage = { seq?: number; message_id?: string; id?: string };

export interface RuntimeNotificationScheduler {
  schedule(fn: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
}

const systemNotificationScheduler: RuntimeNotificationScheduler = {
  schedule: (fn, ms) => scheduleNodeTimeout(fn, ms),
  cancel: (timer) => clearNodeTimeout(timer as ReturnType<typeof scheduleNodeTimeout>),
};

export function inboxNoticeMessageIdentity(message: InboxNoticeIdentityMessage): string {
  const seq = typeof message.seq === "number" && Number.isFinite(message.seq) && message.seq > 0
    ? Math.floor(message.seq)
    : null;
  if (seq !== null) {
    return `s:${seq}`;
  }
  const id = typeof message.message_id === "string" && message.message_id.length > 0
    ? message.message_id
    : typeof message.id === "string" && message.id.length > 0
      ? message.id
      : "";
  return id.length > 0 ? `m:${id}` : "";
}

export function computeInboxNoticeFingerprint(
  messages: readonly InboxNoticeIdentityMessage[],
): string {
  const keys: string[] = [];
  for (const m of messages) {
    const key = inboxNoticeMessageIdentity(m);
    if (key.length > 0) keys.push(key);
  }
  if (keys.length === 0) return "";
  keys.sort();
  return keys.join(",");
}

/**
 * Owns pending busy-delivery notification state.
 *
 * The count is intentionally separate from inbox length: it tracks messages
 * queued since the last notification attempt, so compaction suppression and
 * encode failures can restore the notification debt without duplicating inbox
 * state.
 *
 * It also holds the last-written notice fingerprint (a derived dedup memo, NOT
 * a cursor): the unread-set identity last SUCCESSFULLY written to the runtime
 * over stdin, scoped to the session it was written under. This lets
 * sendStdinNotification suppress byte-identical re-injection of an already-
 * delivered, not-yet-consumed unread-set (the inbox-notice 429 retry storm),
 * while never suppressing a genuinely changed set. The model-seen / consume
 * boundary remains the single source of truth; this memo only remembers "what
 * was last sent" and is compared against a set recomputed from that boundary.
 *
 * The failed-encode memo is separate: it remembers an unsupported busy-send
 * attempt for the same unread-set so a closed steering gate does not trigger a
 * blind retry loop. Unlike a written notice, this memo must not consume pending
 * debt; callers keep pending queued and retry only from a signal that can
 * actually reopen delivery, such as runtime progress or the turn boundary.
 *
 * The contributed-identity set is narrower than a consume cursor: it records
 * which still-pending messages have already contributed to a content-free inbox
 * update in this session. Later batches may still report the total pending
 * count, but they must not count an already-contributed row as changed again.
 * Pruning against the current inbox keeps the memo from hiding a row that was
 * consumed/read and then re-arrived with the same server identity.
 *
 * Task #triage:#399: the outstanding-notice hold (outstandingNoticeHold.ts).
 * A held busy notice moves its debt from `pendingCount` to `heldNoticeDebt`,
 * so runtime progress does not retry it; the messages stay in the inbox,
 * uncontributed, so the turn-end delivery tells them. Releasing the hold
 * gives the debt back to `pendingCount`, the state before the hold.
 */
export class RuntimeNotificationState {
  private timerValue: unknown | null = null;
  private pendingCountValue = 0;
  private lastNoticeFingerprint: string | null = null;
  private lastNoticeSessionId: string | null = null;
  private lastEncodeFailedFingerprint: string | null = null;
  private lastEncodeFailedSessionId: string | null = null;
  /** Session of a busy notice the encoder refused and nothing written since; kept even when the fingerprint is empty. */
  private encodeRefusedSessionId: string | null = null;
  private contributedSessionId: string | null = null;
  /** Identity -> when it was first told (contributionSeq at that write). */
  private contributedIdentities = new Map<string, number>();
  private contributionSeq = 0;
  private readonly noticeHold = new OutstandingNoticeHold();
  private heldNoticeDebtValue = 0;
  /** The "Older unread" count of the last wake-up notice written with the Server's rows, and the session it was written to. */
  private olderMessagesValue: number | null = null;
  private olderMessagesSessionId: string | null = null;

  constructor(private readonly scheduler: RuntimeNotificationScheduler = systemNotificationScheduler) {}

  get pendingCount(): number {
    return this.pendingCountValue;
  }

  /** What the last notice written to `sessionId` returned as `olderMessages` (shared formatAgentInboxNotice); null in another session. */
  previousOlderMessages(sessionId: string | null): number | null {
    return this.olderMessagesSessionId === sessionId ? this.olderMessagesValue : null;
  }

  /** Call ONLY after a successful write of that notice. */
  recordOlderMessagesWritten(olderMessages: number | null, sessionId: string | null) {
    this.olderMessagesValue = olderMessages;
    this.olderMessagesSessionId = sessionId;
  }

  get timer(): unknown | null {
    return this.timerValue;
  }

  get hasTimer(): boolean {
    return this.timerValue !== null;
  }

  add(count = 1): number {
    this.pendingCountValue += count;
    return this.pendingCountValue;
  }

  clearPending() {
    this.pendingCountValue = 0;
  }

  remove(count: number) {
    if (!Number.isFinite(count) || count <= 0) return this.pendingCountValue;
    this.pendingCountValue = Math.max(0, this.pendingCountValue - Math.floor(count));
    return this.pendingCountValue;
  }

  clearTimer() {
    if (this.timerValue) {
      this.scheduler.cancel(this.timerValue);
      this.timerValue = null;
    }
  }

  clear() {
    this.noticeHold.reset();
    this.heldNoticeDebtValue = 0;
    this.clearPending();
    this.clearTimer();
    this.clearNoticeFingerprint();
  }

  /** Busy notice debt held behind an outstanding notice (not in `pendingCount`). */
  get heldNoticeDebt(): number {
    return this.heldNoticeDebtValue;
  }

  /** Whether a hold is armed in any session (cheap check before computing what it gives back). */
  get isNoticeHoldArmed(): boolean {
    return this.noticeHold.isArmed;
  }

  /** Busy notices held since the outstanding one landed. */
  get heldNoticeCount(): number {
    return this.noticeHold.suppressedCount;
  }

  /** Whether a busy pure notice to this session waits behind an outstanding one. */
  isNoticeHeld(sessionId: string | null): boolean {
    return this.noticeHold.holds(sessionId);
  }

  /** Hold a busy notice whose debt `count` was taken from pending; returns the notices held so far. */
  holdNotice(count: number): number {
    if (Number.isFinite(count) && count > 0) this.heldNoticeDebtValue += Math.floor(count);
    return this.noticeHold.noteSuppressed();
  }

  /**
   * A pure notice landed in `sessionId` (call ONLY after a successful write).
   * It covered what was held (its window included the held debt), so the
   * debt is settled. Returns how many notices were held before it (a
   * break-through), else 0.
   */
  armNoticeHold(sessionId: string | null): number {
    this.heldNoticeDebtValue = 0;
    return this.noticeHold.arm(sessionId);
  }

  /**
   * A write that is not a pure notice told what was held (call ONLY after a
   * successful write): the held debt is settled. The hold itself stays as it
   * is: the outstanding notice is still outstanding.
   */
  settleHeldNoticeDebt(): void {
    this.heldNoticeDebtValue = 0;
  }

  /**
   * Ends the hold and gives its held debt back to pending, at most
   * `untoldCount` (the inbox rows still untold in this session: reads,
   * purges and wake-loop parks take rows out without touching the debt, and
   * debt with nothing behind it would read as untold work for ever).
   * Returns what was given back; null when no hold was armed.
   */
  releaseNoticeHold(untoldCount: number): { suppressed: number; heldDebt: number } | null {
    const released = this.noticeHold.release();
    const heldDebt = Math.min(this.heldNoticeDebtValue, Math.max(0, Math.floor(untoldCount)));
    this.heldNoticeDebtValue = 0;
    if (heldDebt > 0) this.pendingCountValue += heldDebt;
    return released ? { ...released, heldDebt } : null;
  }

  /**
   * True iff this exact unread-set was already successfully written in THIS
   * session (per-(agent,session) scope — never suppress across a session
   * change). Empty fingerprint always returns false (fail toward sending).
   */
  isDuplicateNotice(fingerprint: string, sessionId: string | null): boolean {
    if (fingerprint.length === 0) return false;
    return this.lastNoticeFingerprint === fingerprint && this.lastNoticeSessionId === sessionId;
  }

  /** Register a fingerprint as written — call ONLY after a successful stdin write. */
  recordNoticeWritten(
    fingerprint: string,
    sessionId: string | null,
    messages: readonly InboxNoticeIdentityMessage[] = [],
  ) {
    this.lastNoticeFingerprint = fingerprint;
    this.lastNoticeSessionId = sessionId;
    this.lastEncodeFailedFingerprint = null;
    this.lastEncodeFailedSessionId = null;
    this.encodeRefusedSessionId = null;
    this.ensureContributionSession(sessionId);
    this.contributionSeq += 1;
    for (const message of messages) {
      const identity = inboxNoticeMessageIdentity(message);
      if (identity.length > 0 && !this.contributedIdentities.has(identity)) {
        this.contributedIdentities.set(identity, this.contributionSeq);
      }
    }
  }

  /**
   * A point in the told history: a message told after it has a later mark.
   * Taken when the daemon decides to stop an idle runtime, so what is told to
   * the dying process after that is not mistaken for something the agent saw
   * and chose to leave (see `hasContributedMessage`'s `toldBy`). Also taken
   * at each turn's start, for `forgetContributedSince`.
   */
  contributionMark(): number {
    return this.contributionSeq;
  }

  /**
   * Un-tells what was told after `mark` (`contributionMark`): a turn that
   * failed without model output (a provider quota error) never showed its
   * notices to the model, so the next delivery names those messages again.
   * The last notice was written after the mark too, so it no longer counts
   * as a duplicate. Returns how many identities were forgotten.
   */
  forgetContributedSince(mark: number): number {
    if (this.contributionSeq <= mark) return 0;
    this.lastNoticeFingerprint = null;
    this.lastNoticeSessionId = null;
    let forgotten = 0;
    for (const [identity, toldAt] of [...this.contributedIdentities]) {
      if (toldAt > mark) {
        this.contributedIdentities.delete(identity);
        forgotten += 1;
      }
    }
    return forgotten;
  }

  /** `toldBy`: count it only if it was told at or before that mark (`contributionMark`). */
  hasContributedMessage(message: InboxNoticeIdentityMessage, sessionId: string | null, toldBy?: number): boolean {
    this.adoptLearnedSessionId(sessionId);
    if (this.contributedSessionId !== sessionId) return false;
    const identity = inboxNoticeMessageIdentity(message);
    if (identity.length === 0) return false;
    const toldAt = this.contributedIdentities.get(identity);
    return toldAt !== undefined && (toldBy === undefined || toldAt <= toldBy);
  }

  filterUncontributedMessages<T extends InboxNoticeIdentityMessage>(
    messages: readonly T[],
    sessionId: string | null,
  ): T[] {
    this.adoptLearnedSessionId(sessionId);
    if (this.contributedSessionId !== sessionId || this.contributedIdentities.size === 0) {
      return [...messages];
    }
    return messages.filter((message) => {
      const identity = inboxNoticeMessageIdentity(message);
      return identity.length === 0 || !this.contributedIdentities.has(identity);
    });
  }

  pruneContributedToPending(messages: readonly InboxNoticeIdentityMessage[], sessionId: string | null) {
    this.ensureContributionSession(sessionId);
    if (this.contributedIdentities.size === 0) return;
    const pending = new Set<string>();
    for (const message of messages) {
      const identity = inboxNoticeMessageIdentity(message);
      if (identity.length > 0) pending.add(identity);
    }
    for (const identity of [...this.contributedIdentities.keys()]) {
      if (!pending.has(identity)) {
        this.contributedIdentities.delete(identity);
      }
    }
  }

  isDuplicateEncodeFailedNotice(fingerprint: string, sessionId: string | null): boolean {
    if (fingerprint.length === 0) return false;
    return this.lastEncodeFailedFingerprint === fingerprint && this.lastEncodeFailedSessionId === sessionId;
  }

  /** A busy notice for this session was refused by the runtime's encoder (e.g. Codex's closed steering window) and not written since. */
  hasEncodeFailedNotice(sessionId: string | null): boolean {
    return this.encodeRefusedSessionId !== null && this.encodeRefusedSessionId === sessionId;
  }

  recordNoticeEncodeFailed(fingerprint: string, sessionId: string | null) {
    this.encodeRefusedSessionId = sessionId;
    if (fingerprint.length === 0) return;
    this.lastEncodeFailedFingerprint = fingerprint;
    this.lastEncodeFailedSessionId = sessionId;
  }

  /**
   * Forgets what was told; an outstanding notice goes with it. Its held debt
   * is dropped, not given back (callers that owe a flush release the hold
   * first): the rows stay uncontributed, so the next idle or turn-end
   * delivery tells them.
   */
  clearNoticeFingerprint() {
    this.noticeHold.reset();
    this.heldNoticeDebtValue = 0;
    this.lastNoticeFingerprint = null;
    this.lastNoticeSessionId = null;
    this.lastEncodeFailedFingerprint = null;
    this.lastEncodeFailedSessionId = null;
    this.encodeRefusedSessionId = null;
    this.contributedSessionId = null;
    this.contributedIdentities.clear();
  }

  schedule(callback: () => void, delayMs: number): boolean {
    if (this.timerValue) return false;
    this.timerValue = this.scheduler.schedule(callback, delayMs);
    return true;
  }

  takePendingAndClearTimer(): number {
    const count = this.pendingCountValue;
    this.pendingCountValue = 0;
    this.clearTimer();
    return count;
  }

  private ensureContributionSession(sessionId: string | null) {
    if (this.contributedSessionId === sessionId) return;
    if (this.adoptLearnedSessionId(sessionId)) return;
    this.contributedSessionId = sessionId;
    this.contributedIdentities.clear();
  }

  /**
   * Task #389: a fresh session's id is unknown when its first prompt is
   * written and arrives later with session_init. It is the same session, so
   * what was told to it stays told; reads and writes both adopt the learned
   * id. Any other change is a different session and starts empty.
   */
  private adoptLearnedSessionId(sessionId: string | null): boolean {
    if (this.contributedSessionId !== null || sessionId === null) return false;
    this.contributedSessionId = sessionId;
    return true;
  }
}
