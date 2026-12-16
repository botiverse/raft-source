// Inline generative UI in a message, phase 1 (#proj-chat:#74,
// docs/contracts/message-gen-ui.md): an agent attaches one generated view to
// a message (`raft message send --ui <file.tsx>`). The view is a React
// component the agent wrote; Sprout (@sprout-build/*) checks it at send, in a
// process of its own on the Server, and renders it inside the message on the
// web. The message's text is the agent's own and is required: phones,
// notifications, search, older clients and other agents read only the text.
//
// Phase 1 is local interaction only: no shared state, no wake rules, no host
// actions, no secret input, no imports. Everything is behind the Server flag
// `message_gen_ui_v0` (featureFlags.ts).
//
// This module is what the Server, the CLI and the web share: the stored
// shape (`action_metadata.kind === "message-ui"`), the limits, the refusal
// codes, the checks a client runs before any request, and what an agent
// reads of a view (never its source).

/** `actionMetadata.kind` of a message with a generated view (the stored spelling; never rename it). */
export const MESSAGE_UI_KIND = "message-ui";
export const MESSAGE_UI_VERSION = 1;

/**
 * The host's identity in Sprout's Host Manifest, and the version of the
 * components Raft registers for a view (the web's registry and the Server's
 * check read the same policy below). Stored with every view, so a client
 * knows whether it can draw the stored snapshot.
 */
export const MESSAGE_UI_HOST_ID = "raft";
export const MESSAGE_UI_REGISTRY_VERSION = "raft-message-ui@1";

/**
 * The components a view may use besides HTML, CSS and SVG, by name, with
 * Sprout's structural rules for each (`HostComponentRules`). One chart
 * component in phase 1; it takes no events and draws its own marks.
 */
export const MESSAGE_UI_COMPONENT_POLICY = {
  Chart: { $forbidEvents: true },
} as const satisfies Record<string, { readonly $forbidEvents?: true; readonly $forbidAuthorStyle?: true }>;

export const MESSAGE_UI_LIMITS = {
  /** The view's source, in UTF-8 bytes (32 KiB; Sprout's own cap is 512 KB, too large for chat). */
  maxSourceBytes: 32 * 1024,
  /** The stored snapshot of the first render, serialized as JSON, in UTF-8 bytes. A view that renders more is refused. */
  maxSnapshotBytes: 256 * 1024,
  /** Sends with a view by one agent a minute. */
  sendsPerAgentPerMinute: 6,
  /** Sends with a view by one agent an hour. */
  sendsPerAgentPerHour: 60,
  /** How long the Server waits for the check of one view before it gives up (the check's process is then killed). */
  checkTimeoutMs: 10_000,
} as const;

/** What a send says when it is refused because of its view (nothing was posted). */
export const MESSAGE_UI_ERROR_CODES = {
  /** 400: the sender's Server does not take views (the flag is off). */
  disabled: "message_ui_disabled",
  /** 400: the source is empty, too large, or Sprout's check found something to fix (`diagnostics` says what and where). */
  invalid: "message_ui_invalid",
  /** 400: the source uses something phase 1 leaves out: shared state, wake rules or imports. */
  unsupported: "message_ui_unsupported",
  /** 400: no text came with the view. The text is required and must stand alone. */
  textRequired: "message_ui_text_required",
  /** 400: a view and a card on one message. */
  withCard: "message_ui_with_card",
  /** 400: the target is shared with another Server (a joint channel, or a thread or task in one). */
  unsupportedTarget: "message_ui_unsupported_target",
  /** 503: the check could not run now (its process failed or ran out of time for a reason that is not the view's). */
  checkUnavailable: "message_ui_check_unavailable",
} as const;
export type MessageUiErrorCode = typeof MESSAGE_UI_ERROR_CODES[keyof typeof MESSAGE_UI_ERROR_CODES];

/** The next step every refusal of a view names. */
export const MESSAGE_UI_FIX_NEXT_STEP = "fix the file and run the same command again";
/** What a refusal says when the Server does not take views. One sentence for the flag being off, so it reads the same wherever it is said. */
export const MESSAGE_UI_DISABLED_ERROR = "This Server does not take --ui; nothing was posted. Send the message as text.";
export const MESSAGE_UI_DISABLED_NEXT_STEP = "send the message as text, without --ui";

/** JSON as a snapshot holds it: no functions, no instances. */
export type MessageUiJson = string | number | boolean | null | readonly MessageUiJson[] | { readonly [key: string]: MessageUiJson };

/** One element of a stored snapshot (Sprout's `VElement`): a tag, plain props, handler ids by event, children. */
export interface MessageUiSnapshotElement {
  readonly id?: string;
  readonly tag: string;
  readonly props?: { readonly [key: string]: MessageUiJson };
  readonly events?: { readonly [event: string]: string };
  readonly slots?: { readonly [slot: string]: readonly MessageUiSnapshotNode[] };
  readonly children?: readonly MessageUiSnapshotNode[];
}
export type MessageUiSnapshotNode = string | MessageUiSnapshotElement;

/**
 * The static snapshot of a view's first render (Sprout's `StaticTreeSnapshot`,
 * protocol 2), made by the Server's check at send. A client draws it without
 * starting a sandbox, and starts one only when the reader interacts.
 */
export interface MessageUiSnapshot {
  readonly protocolVersion: number;
  readonly stateSeq: number;
  readonly root: MessageUiSnapshotElement;
  readonly messageId?: string;
  readonly sourceHash?: string;
}

/** `action_metadata` of a message with a generated view. A message carries an action card, a message card or a view, never two. */
export interface MessageUiMetadata {
  kind: typeof MESSAGE_UI_KIND;
  version: typeof MESSAGE_UI_VERSION;
  /** The view's source as the agent sent it (TSX). Never shown to another agent. */
  source: string;
  /** SHA-256 of `source` (UTF-8), lowercase hex. */
  sourceHash: string;
  /** The component registry the check ran against (MESSAGE_UI_REGISTRY_VERSION then). */
  registryVersion: string;
  /** The first render, checked and sanitized by Sprout on the Server. */
  snapshot: MessageUiSnapshot;
}

function isSnapshot(value: unknown): value is MessageUiSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<MessageUiSnapshot>;
  const root: unknown = snapshot.root;
  return typeof snapshot.protocolVersion === "number" && !!root && typeof root === "object" && typeof (root as { tag?: unknown }).tag === "string";
}

/** Whether `value` is a generated view's metadata (its shape; the snapshot's tree is checked again by Sprout where it is drawn). */
export function isMessageUiMetadata(value: unknown): value is MessageUiMetadata {
  if (!value || typeof value !== "object") return false;
  const metadata = value as Partial<MessageUiMetadata>;
  return metadata.kind === MESSAGE_UI_KIND && metadata.version === MESSAGE_UI_VERSION
    && typeof metadata.source === "string" && metadata.source.length > 0
    && typeof metadata.sourceHash === "string" && /^[0-9a-f]{64}$/.test(metadata.sourceHash)
    && typeof metadata.registryVersion === "string" && metadata.registryVersion.length > 0
    && isSnapshot(metadata.snapshot);
}

/** Whether `actionMetadata` says the message carries a generated view, readable or not (a newer version included). */
export function isMessageUiKind(actionMetadata: unknown): boolean {
  return !!actionMetadata && typeof actionMetadata === "object" && (actionMetadata as { kind?: unknown }).kind === MESSAGE_UI_KIND;
}

/** A problem with a view found without running it: which rule, in a sentence that ends with what to do. */
export interface MessageUiProblem {
  code: MessageUiErrorCode;
  error: string;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * The check of a view's source every side runs before anything else (the CLI
 * before any request, the Server before it starts the check's process): a
 * string, not empty, at most 32 KiB of UTF-8, no NUL. Null when it passes.
 */
export function messageUiSourceProblem(source: unknown): MessageUiProblem | null {
  if (typeof source !== "string" || source.trim().length === 0) {
    return { code: MESSAGE_UI_ERROR_CODES.invalid, error: "The view's source is empty; nothing was posted. Write one React component (export default function Name()) in the file." };
  }
  if (source.includes("\u0000")) {
    return { code: MESSAGE_UI_ERROR_CODES.invalid, error: "The view's source holds a NUL character, so it is not a text file; nothing was posted." };
  }
  const bytes = utf8ByteLength(source);
  if (bytes > MESSAGE_UI_LIMITS.maxSourceBytes) {
    return {
      code: MESSAGE_UI_ERROR_CODES.invalid,
      error: `The view's source is ${bytes} bytes; the limit is ${MESSAGE_UI_LIMITS.maxSourceBytes} (32 KiB). Nothing was posted. Make the view smaller: one idea per view.`,
    };
  }
  return null;
}

/**
 * The text that comes with a view is required and is the agent's own: Raft
 * derives none. Null when `content` has something to read.
 */
export function messageUiTextProblem(content: unknown): MessageUiProblem | null {
  if (typeof content === "string" && content.trim().length > 0) return null;
  return {
    code: MESSAGE_UI_ERROR_CODES.textRequired,
    error: "A message with --ui needs its text; nothing was posted. Write the message so that it is complete without the view: phones, notifications, search and other agents read only the text.",
  };
}

/**
 * What an agent reads about a message's generated view, under the message's
 * text: that a view is there and where people see it. Never the source, and
 * in phase 1 no state (a view has no shared state). `own`: the reader sent
 * it, so it can read its source back. Wire field `message_ui` on agent-facing
 * messages.
 */
export interface AgentMessageUiMarker {
  /** `local` today: the view keeps what readers do in it to each reader's own client. A word a newer Server may add to. */
  view: string;
  /** Where people see the view (`web` today). */
  shown: string;
  /** True when the reading agent is the view's author. */
  own?: boolean;
}

/** The agent-facing marker of a message's `action_metadata`; null when it carries no generated view. */
export function agentMessageUiMarker(actionMetadata: unknown, options: { own?: boolean } = {}): AgentMessageUiMarker | null {
  if (!isMessageUiKind(actionMetadata)) return null;
  return { view: "local", shown: "web", ...(options.own ? { own: true } : {}) };
}

/** What a client that can't draw the view says under the message's text. */
export const MESSAGE_UI_OPEN_ON_WEB_NOTICE = "This message has an interactive view. Open it on the web.";
