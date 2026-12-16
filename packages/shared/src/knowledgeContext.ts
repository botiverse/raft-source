export const MIN_KNOWLEDGE_CONTEXT_LENGTH = 12;
export const MAX_KNOWLEDGE_CONTEXT_LENGTH = 500;
export const RAFT_CLIENT_CAPABILITIES_HEADER = "X-Raft-Client-Capabilities";
export const MANUAL_CONTEXT_CAPABILITY = "manual-context-v1";
const PLAN_UPGRADE_CARD_CAPABILITY_VERSION = 1;
/**
 * A client's declaration, in its `X-Raft-Client-Capabilities` request header,
 * that it can post `plan:upgrade` action cards. CLIs before Computer 1.0.53
 * refused the type locally (they checked a card against the types they were
 * built with); a CLI that declares this sends any card to the Server, which
 * checks it. `@<version>` as in the guide-app tokens; 1 is the
 * card with the gates the Server's upgrade-card hints name (history_30d,
 * upload_monthly_quota, upload_file_size), and a hint that needs a newer form
 * would ask for a higher one. The Server offers the hint only to a client
 * that can post the card (agentUpgradeCardService).
 */
export const PLAN_UPGRADE_CARD_CAPABILITY = `action-card:plan:upgrade@${PLAN_UPGRADE_CARD_CAPABILITY_VERSION}`;
/**
 * A client's declaration that it has `raft inbox read` (RFC 081). The Server
 * teaches inbox items in an external agent's guide (`GET /context`) only to a
 * client that declares it: that agent's CLI is whatever it installed, so a
 * guide naming a command the CLI lacks would answer `unknown command` on the
 * first read. Managed agents need no token: the daemon builds their prompt
 * with the CLI it ships. Versioned like the other tokens.
 */
const INBOX_ITEMS_CAPABILITY_VERSION = 1;
export const INBOX_ITEMS_CAPABILITY = `inbox-items@${INBOX_ITEMS_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares INBOX_ITEMS_CAPABILITY, at its version or later. */
export function hasInboxItemsCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^inbox-items@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= INBOX_ITEMS_CAPABILITY_VERSION;
  });
}

/**
 * A client's declaration that it has `raft message send --ui` and `raft ui
 * guide` (#proj-chat:#74). The Server puts the Inline views entry in an
 * external agent's guide (`GET /context`) only for a client that declares it
 * (and only while `message_gen_ui_v0` is on for its Server): that agent's CLI
 * is whatever it installed. Managed agents need no token: the daemon builds
 * their prompt with the CLI it ships. Versioned like the other tokens.
 */
const MESSAGE_UI_CAPABILITY_VERSION = 1;
export const MESSAGE_UI_CAPABILITY = `message-ui@${MESSAGE_UI_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares MESSAGE_UI_CAPABILITY, at its version or later. */
export function hasMessageUiCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^message-ui@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= MESSAGE_UI_CAPABILITY_VERSION;
  });
}

/**
 * A client's declaration that it has the agent's own App notification
 * choices (RFC 081 §15.6, D26, D27): `raft thread follow/unfollow --target
 * "app:<app>/<ref>"` and `raft inbox mute/unmute --target "app:<app>"
 * [--category <id>]`. The wake-up text names those commands (an App item's
 * `unfollow:` / `mute:` lines, "followed again") only for an agent whose CLI
 * declared it, judged as `delivery: "inbox"` is for INBOX_ITEMS_CAPABILITY
 * (§15.10 note 4; server `agentCliInboxItems.ts`): a command the CLI lacks
 * would answer `unknown command`. Versioned like the other tokens.
 */
const APP_NOTIFICATION_CHOICES_CAPABILITY_VERSION = 1;
export const APP_NOTIFICATION_CHOICES_CAPABILITY = `app-notification-choices@${APP_NOTIFICATION_CHOICES_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares APP_NOTIFICATION_CHOICES_CAPABILITY, at its version or later. */
export function hasAppNotificationChoicesCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^app-notification-choices@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= APP_NOTIFICATION_CHOICES_CAPABILITY_VERSION;
  });
}

/**
 * A client's declaration that its `raft reminder` commands call the Reminder
 * app where a Server's reminders moved there (the agent context's
 * `features.reminderApp`). The Server teaches an external agent's guide
 * (`GET /context`) the Reminder app's `raft reminder` only for a client that
 * declares it: an older CLI sends those commands to the legacy reminder API,
 * which refuses external agents. Managed agents need no token: the daemon
 * builds their prompt with the CLI it ships. Versioned like the other tokens.
 */
const REMINDER_APP_CLI_CAPABILITY_VERSION = 1;
export const REMINDER_APP_CLI_CAPABILITY = `reminder-app-cli@${REMINDER_APP_CLI_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares REMINDER_APP_CLI_CAPABILITY, at its version or later. */
export function hasReminderAppCliCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^reminder-app-cli@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= REMINDER_APP_CLI_CAPABILITY_VERSION;
  });
}

/**
 * A client's declaration, in its `X-Raft-Client-Capabilities` request header,
 * that its `/runtime-options` decoder accepts `option.raftCapabilities`
 * (`ResolvedRuntimeRaftCapabilities`). Released mobile apps (1.12, 1.13) decode
 * runtime options strictly and fail on unknown keys, so the Server attaches
 * `raftCapabilities` to `/runtime-options` rows only when this capability is
 * declared (docs/contracts/runtime-capabilities.md).
 */
const RUNTIME_OPTIONS_CAPABILITIES_VERSION = 1;
export const RUNTIME_OPTIONS_CAPABILITIES_CLIENT_CAPABILITY = `runtime-options-capabilities@${RUNTIME_OPTIONS_CAPABILITIES_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares `runtime-options-capabilities@1` (or later). */
export function hasRuntimeOptionsCapabilitiesCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^runtime-options-capabilities@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= RUNTIME_OPTIONS_CAPABILITIES_VERSION;
  });
}

/**
 * A runner's declaration that it acks reminder due items through the Server
 * (`POST /app-sources/ack`, which writes `reminder_source_acknowledgements`),
 * never only in its local reminder cache (RFC 081 D17). The Server lists
 * reminder items (`reminder:<id>`) in `inbox check`, and answers `inbox read`
 * / `inbox dismiss` of one, only for a request that declares it: an ack the
 * Server never saw would leave the item listed for good. The daemon's
 * credential proxy appends it to the agent-API requests it forwards; the CLI
 * never declares it itself. Without it the daemon's own due-item path
 * delivers the reminder. Versioned like the other tokens.
 */
const REMINDER_SERVER_ACK_CAPABILITY_VERSION = 1;
export const REMINDER_SERVER_ACK_CAPABILITY = `reminder-server-ack@${REMINDER_SERVER_ACK_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares REMINDER_SERVER_ACK_CAPABILITY, at its version or later. */
export function hasReminderServerAckCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^reminder-server-ack@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= REMINDER_SERVER_ACK_CAPABILITY_VERSION;
  });
}

/**
 * A client's declaration that its `raft message resolve` takes
 * `--forwarded <n>`. A forwarded message cut in an agent's snapshot names that
 * command only for a client that declares it: an older CLI refuses the option.
 * The CLI declares it, and the daemon too, for the deliveries it receives (it
 * ships the same CLI). Versioned like the other tokens.
 */
const FORWARDED_RESOLVE_CAPABILITY_VERSION = 1;
export const FORWARDED_RESOLVE_CAPABILITY = `message-resolve-forwarded@${FORWARDED_RESOLVE_CAPABILITY_VERSION}`;

/**
 * A client's declaration that it reads a message too long for one read page
 * a page at a time (agentReadPage.ts): a read page may cut the body of a
 * message over a whole page (`body_cut`, left unread), and `raft message
 * resolve` pages a long body (`from`, `body_page`), booking only the page
 * that reaches the end. A client that does not declare it (every CLI before
 * it, and older SDKs) gets such a message whole and marked read, as before:
 * nothing else could ever read it to the end. Declared by the CLI and the SDK.
 */
const RESOLVE_BODY_PAGES_CAPABILITY_VERSION = 1;
export const RESOLVE_BODY_PAGES_CAPABILITY = `message-resolve-body-pages@${RESOLVE_BODY_PAGES_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares RESOLVE_BODY_PAGES_CAPABILITY, at its version or later. */
export function hasResolveBodyPagesCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^message-resolve-body-pages@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= RESOLVE_BODY_PAGES_CAPABILITY_VERSION;
  });
}

/**
 * A reader's declaration that it reads the attached-frames writing
 * (agentText/attachedFrames.ts: a header that says `frames=1`, Raft's own
 * `[raft …]` lines under a message, someone else's text behind `│`) and that
 * its standing prompt explains it. The Server composes a few agent-facing
 * texts itself (the external agent's guide, the idle task notice, the task v2
 * refusals) and measures read pages in the form the reader prints: it does
 * both in the frames writing only for a request that declares this, and in
 * the writing from before for every other (older Computers, CLIs and SDKs).
 * A client declares it exactly when it is built with
 * RAFT_MESSAGE_FRAMES_WRITING on (messageFramesClientCapabilities). The
 * Computer declares it on its own Server calls only: a call it proxies for a
 * CLI or an SDK carries what that caller declared. Versioned like the other
 * tokens.
 */
const MESSAGE_FRAMES_CAPABILITY_VERSION = 1;
export const MESSAGE_FRAMES_CAPABILITY = `message-frames@${MESSAGE_FRAMES_CAPABILITY_VERSION}`;

/**
 * `measured_writing` of a read page (a history read, an inbox read of a
 * conversation, a message resolve): the Server measured it in the frames
 * writing, because the request declared MESSAGE_FRAMES_CAPABILITY. The
 * reader prints that page in the writing the response names; a response
 * without the field (an older or rolled-back Server, a request that declared
 * nothing) is printed in the writing from before. So what was measured is
 * what is printed, whichever of the Server and the reader is the newer.
 */
export const AGENT_READ_MEASURED_WRITING_FRAMES = "frames";

/** Whether a response's `measured_writing` names the frames writing (anything else, or nothing: the writing from before). */
export function isMeasuredInFrames(response: { measured_writing?: unknown } | null | undefined): boolean {
  return response?.measured_writing === AGENT_READ_MEASURED_WRITING_FRAMES;
}

/** Whether a request's `X-Raft-Client-Capabilities` value declares MESSAGE_FRAMES_CAPABILITY, at its version or later. */
export function hasMessageFramesCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^message-frames@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= MESSAGE_FRAMES_CAPABILITY_VERSION;
  });
}

/**
 * A CLI's declaration that its printers never put someone else's text at the
 * start of a line: what a member, an agent or an App wrote follows a sender
 * on a header line or stands behind `│`, in every command's output (the
 * column-0 rule, #wg-ax:#81; guard: columnZeroGuard.test.ts in the daemon
 * and the Server). It means exactly that and nothing else, with one exception
 * stated by name: the output of the program `raft integration exec` runs
 * is that program's, passed through as it comes (the
 * CLI writes nothing of its own, on stdout or stderr, once that program has
 * started). The promise covers everything else
 * the CLI prints. The external
 * agent's guide says where a `[Raft …]` notice counts
 * (RAFT_NOTICE_LINES_SENTENCE) only to a CLI that declares it: an older CLI
 * prints an App event's later lines at the left in `raft message check` and
 * `raft inbox read`, where the sentence would be false. The CLI declares it,
 * alone, while its own guard has no open row (packages/cli/src/client.ts
 * says when; the SDK does not). The Computer does not declare it on its own calls: its standing
 * prompt says the sentence itself, and it ships the CLI it was built with.
 * Versioned like the other tokens: a later version must still mean
 * everything version 1 means (the reader takes `@2` for `@1`); a narrower or
 * different claim gets a new token name.
 */
const COLUMN_ZERO_CAPABILITY_VERSION = 1;
export const COLUMN_ZERO_CAPABILITY = `column-zero@${COLUMN_ZERO_CAPABILITY_VERSION}`;

/** Whether a request's `X-Raft-Client-Capabilities` value declares COLUMN_ZERO_CAPABILITY, at its version or later. */
export function hasColumnZeroCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^column-zero@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= COLUMN_ZERO_CAPABILITY_VERSION;
  });
}

/** Whether a request's `X-Raft-Client-Capabilities` value declares FORWARDED_RESOLVE_CAPABILITY, at its version or later. */
export function hasForwardedResolveCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^message-resolve-forwarded@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= FORWARDED_RESOLVE_CAPABILITY_VERSION;
  });
}

export const MANUAL_INDEX_COMMAND ="raft manual get index --intent \"Learn available Raft workflows\" --reason \"Browse the topic catalog after a missing topic\"";

export type KnowledgeContextField = "intent" | "reason";

export function hasManualContextCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw
    .split(",")
    .some((value) => value.trim().toLowerCase() === MANUAL_CONTEXT_CAPABILITY);
}

/**
 * Whether a request's `X-Raft-Client-Capabilities` value declares
 * PLAN_UPGRADE_CARD_CAPABILITY, at its version or later. A token without a
 * whole version from 1 declares nothing; other tokens are ignored.
 */
export function hasPlanUpgradeCardCapability(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  return raw.split(",").some((value) => {
    const match = /^action-card:plan:upgrade@([1-9][0-9]*)$/u.exec(value.trim());
    return match !== null && Number(match[1]) >= PLAN_UPGRADE_CARD_CAPABILITY_VERSION;
  });
}

export type KnowledgeContextValidationResult =
  | { ok: true; value: string }
  | { ok: false; value: null; error: string };

export function validateKnowledgeContext(
  raw: unknown,
  field: KnowledgeContextField,
): KnowledgeContextValidationResult {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: false, value: null, error: `${field} is required` };
  }
  if (typeof raw !== "string") {
    return { ok: false, value: null, error: `${field} must be a string` };
  }

  const value = raw.trim();
  if (value.length < MIN_KNOWLEDGE_CONTEXT_LENGTH) {
    return {
      ok: false,
      value: null,
      error: `${field} must be at least ${MIN_KNOWLEDGE_CONTEXT_LENGTH} characters`,
    };
  }
  if (value.length > MAX_KNOWLEDGE_CONTEXT_LENGTH) {
    return {
      ok: false,
      value: null,
      error: `${field} must be at most ${MAX_KNOWLEDGE_CONTEXT_LENGTH} characters`,
    };
  }

  const unsafeError = classifyUnsafeKnowledgeContext(value, field);
  if (unsafeError) return { ok: false, value: null, error: unsafeError };
  return { ok: true, value };
}

function classifyUnsafeKnowledgeContext(value: string, field: KnowledgeContextField): string | null {
  if (/\[target=.*\bmsg=/.test(value)) return `${field} must not contain raw Slock message headers`;
  if (/```[\s\S]*```/.test(value)) return `${field} must not contain raw prompts or code blocks`;
  if (/https?:\/\//i.test(value)) return `${field} must not contain URLs`;
  if (/\bsk_(?:agent|machine|computer)_[a-z0-9_-]+\b/i.test(value)) {
    return `${field} must not contain credentials`;
  }
  if (/\bBearer\s+\S+/i.test(value) || /\b(?:api[_ -]?key|token|password|secret)\s*[:=]\s*\S+/i.test(value)) {
    return `${field} must not contain credentials`;
  }
  if (value.split(/\r?\n/).length > 4) return `${field} must be a concise natural-language summary`;
  return null;
}
