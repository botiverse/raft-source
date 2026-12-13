import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentStartActiveWorkbench, AxSurfaceText } from "@botiverse/raft-shared";
import { AGENT_BODY_CONTINUATION_PREFIX, AGENT_BODY_LINE_SEPARATOR, agentRaftLineText, foldAgentOneLineText, formatAgentReplyAffordance, indentAgentBodyContinuationLines, linesInsideRaftBlocks, RAFT_BLOCK_TAG_LINE_RE, RAFT_BLOCK_TAG_NAMES, RAFT_MESSAGE_HEADER_RE, raftMessageHeaderHasFrames, raftMessageHeaderTakesRaftLines, readRaftAttached } from "@botiverse/raft-shared";
import { axSurface } from "./agentRuntimeInput";
import type { SessionSummary } from "./agentHost/oarSessionSummary";

/**
 * RFC 070 constructed wake panel (the "v3" arm from §9): built at recycle
 * time from the retired session's transcript tail plus live re-reads of the
 * objects still on disk. The transcript is used as the ACTION LOG (what was
 * tried, what failed), never replayed verbatim; file contents are re-read
 * from the world when possible so the panel shows current state, and content
 * that could not be re-read is labeled with when it was last observed.
 *
 * Evaluation note (2026-09-12): the original offline metrics (entity recall,
 * open-loop retention) and the live jury rubric rewarded prior-work
 * orientation and are superseded. The standard now is behavioral equivalence
 * with real full-context continuations at idle boundaries — in 1,301 such
 * continuations: ~8% opened with a ritual, ~20% touched a prior unresolved
 * failure early, ~8% redid a succeeded command. A construction is good when
 * an agent given it behaves like that distribution, message-first.
 */

const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_PANEL_BUDGET_TOKENS = 8_000;
const OBJECT_CONTENT_CAP_TOKENS = 700;
const RECENT_ACTIONS = 12;
const REREAD_FILE_MAX_BYTES = 64 * 1024;
const RECENT_MESSAGES_DEFAULT = 25;
const MESSAGE_MAX_TOKENS = 2_000;
const MESSAGES_SECTION_CAP_TOKENS = 4_000;
/** Messages are cheap to scan (line grep, no JSON semantics needed beyond
 * chunking), so their harvest window is deeper than the action window. */
const MESSAGE_SCAN_TAIL_BYTES = 16 * 1024 * 1024;
const STALE_OBJECT_BODY_CAP_TOKENS = 300;
/** The summary keeps up to 4,000 characters of the last note. */
const LAST_NOTE_CAP_TOKENS = 1_000;
/** Objects last touched longer ago than this before the session's final
 * action are "out of play": they render as bare pointers with no body. In a
 * real full context, hours-old work is diluted across hundreds of thousands
 * of tokens; a 10k panel concentrates it, so an old note's "Next step:" line
 * gains salience it never had and reads as a live agenda (the R1 bench's
 * dominant misdirection). */
const OBJECT_IN_PLAY_WINDOW_MS = 2 * 3_600_000;
/** Fallback in-play gate (by action index) for transcripts without usable
 * timestamps. */
const OBJECT_IN_PLAY_ACTIONS = 40;
const MAX_PANEL_OBJECTS = 14;

/**
 * RFC 070 §6.5, warm path only. A warm stop cuts a session mid-work, so the
 * panel carries more of the agent's own working state than a cold one: its
 * last notes (the last assistant text of each of its last turns), its open
 * todo list, and a longer action tail. All mechanical, all bounded.
 */
export const WARM_RECENT_ACTIONS = 30;
/** How many turns' last notes the warm panel shows. */
export const WARM_NOTES_MAX = 2;
/** Each note is cut at this many characters (~750 tokens), with a marker. */
export const WARM_NOTE_MAX_CHARS = 3_000;
/** Open todo items shown, and each item's length. */
export const WARM_TODOS_MAX = 20;
export const WARM_TODO_ITEM_MAX_CHARS = 200;
/** One warm action line is cut at this length. */
const WARM_ACTION_LINE_MAX_CHARS = 240;
/** The warm panel's messages section is capped lower than the cold one's (4,000), leaving room for the additions. */
const WARM_MESSAGES_SECTION_CAP_TOKENS = 2_500;
/** The objects in play keep at least this much of a warm panel (a quarter of a smaller budget). */
const WARM_OBJECTS_FLOOR_TOKENS = 1_500;
/** A lone note that must give way is first cut to this length. */
const WARM_NOTE_SHRUNK_CHARS = 1_000;
/** Max newest messages from priority wake/focus targets pinned ahead of older targets in `<recent-messages>`. */
export const PRIORITY_TARGET_RECENT_MAX = 5;
/** Max omitted targets listed in the compact overflow pointer at the bottom of `<recent-messages>`. */
const DROPPED_TARGETS_MAX = 8;
/** Max running Workers or `raft proc` jobs shown per category in `<active-state>`. */
const ACTIVE_STATE_MAX_ITEMS = 8;

/** Token-shaped values an agent may type into a command or a note; masked in
 * the OAR summary's action summaries and in the warm panel's own additions. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // A PEM private key block, whole, or to the end of a cut text only when key
  // material follows the BEGIN line (a bare mention, e.g. in a grep, stays).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|\s*\n[A-Za-z0-9+/=]{16,}[\s\S]*$)/g, "[private key]"],
  // AWS access key ids; JWTs (three base64url parts, the first a JSON header).
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***"],
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{12,}/g, "$1***"],
  [/\b((?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr])[-_][A-Za-z0-9_-]{12,})/g, "***"],
  // A key naming a secret, then its value, quoted or not: `password=…`,
  // `token: "…"`, JSON `{"apiKey": "…"}`, `"client_secret": "…"`.
  [/((?:token|api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?key)["']?\s*[=:]\s*["']?)[^\s&'"]{6,}/gi, "$1***"],
  // An env-style assignment whose upper-case name carries a secret word
  // (`AWS_SECRET_ACCESS_KEY=…`, `DB_PASS="…"`, `export STRIPE_KEY=…`): no
  // space around `=`, as in a .env or a shell line, so code constants stay.
  [/(\b[A-Z][A-Z0-9_]{0,40}(?:KEY|SECRET|TOKEN|PASS|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH)[A-Z0-9_]{0,40}=["']?)[^\s'"]{6,}/g, "$1***"],
  // A lower-case name with secret/password in it (`aws_secret_access_key = …`,
  // `secret_key_base: …`), as in ~/.aws/credentials or a YAML config.
  [/(\b[a-z0-9_]{0,40}(?:secret|passw(?:or)?d)[a-z0-9_]{0,40}\s*[=:]\s*["']?)[^\s&'"]{6,}/g, "$1***"],
  // The password in a URL's userinfo (`postgres://user:pass@host`).
  [/(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s:/@]{1,64}:)[^\s/@]{1,128}@/gi, "$1***@"],
];

/** Mask token-shaped values (shared with the OAR host's session summary). */
export function maskSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((masked, [pattern, replacement]) => masked.replace(pattern, replacement), text);
}

/** Never inject these files' contents into a constructed panel, from either
 * source (live re-read or transcript residue): a workspace routinely holds
 * credentials the retired session read legitimately in place. A second guard:
 * every body that does reach the panel also goes through `maskSecrets`. */
const SENSITIVE_WORD_RE = /(secret|credential|password|token)/i;
const SENSITIVE_DIR_WORD_RE = /^\.?(secrets?|credentials?|passwords?|tokens?)$/;
/** Committed templates of a `.env`, by convention free of real values. */
const ENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_BASENAMES = new Set([".npmrc", ".netrc", ".pgpass", ".git-credentials", "credentials.json", ".envrc", ".htpasswd"]);
const SENSITIVE_EXTENSION_RE = /\.(p12|pfx|jks|keystore|key|pem)$/;
const SENSITIVE_DIRS = new Set([".aws", ".ssh", ".gnupg"]);
/** Shown in place of a withheld file's body, so the agent knows it exists. */
const WITHHELD_NOTE = "contents withheld (looks like a secret file)";

/** Whether a path names a file whose contents must never enter a panel. */
export function isSensitivePath(filePath: string): boolean {
  const segments = filePath.toLowerCase().split(/[\\/]+/).filter(Boolean);
  const base = segments.at(-1) ?? "";
  // A public key is public, wherever it lives.
  if (base.endsWith(".pub")) return false;
  // The words count in the file's own name, or as a whole directory name
  // (`secrets/`): a workspace under `~/tokenizer-work/` is not withheld whole.
  if (SENSITIVE_WORD_RE.test(base)) return true;
  if (segments.slice(0, -1).some((segment) => SENSITIVE_DIR_WORD_RE.test(segment))) return true;
  if (segments.slice(0, -1).some((segment) => SENSITIVE_DIRS.has(segment))) return true;
  if (/^\.env(\..+)?$/.test(base) || base.endsWith(".env")) return !ENV_TEMPLATE_NAMES.has(base);
  if (SENSITIVE_BASENAMES.has(base) || SENSITIVE_EXTENSION_RE.test(base)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)$/.test(base) || /^service-account.*\.json$/.test(base)) return true;
  const parent = segments.at(-2);
  return (parent === ".docker" && base === "config.json") || (parent === ".kube" && base === "config");
}

const FAIL_RE = /(exit code [1-9]|error|Error|ERROR|not found|No such file|failed|Failed|Traceback|refus)/;
const MUTATING_RE = new RegExp(
  "(^|[;&|]\\s*)(rm|mv|cp|mkdir|touch|sed\\s+-i|tee|git\\s+(commit|add|checkout|stash|reset|push)|"
  + "npm\\s+(i|install|run)|pnpm\\s+(i|install|add|run)|pip\\s+install|docker\\s+(run|rm|build)|"
  + "cargo\\s+|make\\b|chmod|ln\\s|raft\\s+(message\\s+send|task\\s+(claim|create|update|done)))|>>?\\s*\\S",
);

/** Whether a shell command changes state (files, installs, raft writes); shared with the OAR host's session summary. */
export function isMutatingCommand(command: string): boolean {
  return MUTATING_RE.test(command);
}

export interface TranscriptAction {
  i: number;
  tool: string;
  input: Record<string, unknown>;
  result: string;
  ok: boolean;
  mutating: boolean;
  ts: string | null;
}

function tokens(text: string): number {
  return Math.max(1, Math.floor((text.length + 3) / 4));
}

function elide(text: string, limit: number): string {
  const flat = foldAgentOneLineText(text || "");
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}

// The blocks Raft writes into an agent's input (RAFT_BLOCK_TAG_NAMES, shared
// with the web's View Context parser): text Raft quotes inside one may not
// close it, and nothing inside one is read back as a received message (a
// standing prompt holds example message lines).
/** A block's closing tag, wherever it stands in quoted text. */
const PANEL_CLOSING_TAG_RE = new RegExp(`</(${RAFT_BLOCK_TAG_NAMES})(?![\\w-])`, "gi");
/** A block's opening tag where it would start a line of quoted text, after any whitespace. */
const PANEL_OPENING_TAG_AT_LINE_START_RE = new RegExp(`(^|${AGENT_BODY_LINE_SEPARATOR.source})(\\s*)<(${RAFT_BLOCK_TAG_NAMES})(?![\\w-])`, "gi");
/** Quoted text that can't close one of Raft's blocks: `</name` becomes `&lt;/name`. */
export function escapePanelClosingTags(text: string): string {
  return text.replace(PANEL_CLOSING_TAG_RE, "&lt;/$1");
}

/**
 * Text placed raw between a block's own tags (MEMORY.md's head): it can't
 * close the block, and none of its lines opens another one. Only those tags
 * change (`<` becomes `&lt;`); every other line stays as written.
 */
export function escapePanelBlockTags(text: string): string {
  return escapePanelClosingTags(text).replace(PANEL_OPENING_TAG_AT_LINE_START_RE, "$1$2&lt;$3");
}

/**
 * An object's content as the panel shows it. It may come from anywhere (an
 * uploaded attachment, a fetched page, a repository file), so every line is
 * quoted like a message body, the first one too, and the panel's closing tags
 * in it are escaped: a file can neither end the block nor start a line that
 * reads as the panel's own, or as a received message's header. The startup
 * memory block shows MEMORY.md's head the same way in the frames writing.
 */
export function quotePanelObjectBody(body: string): string {
  return `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(escapePanelClosingTags(body))}`;
}

/** An object's name inside an attribute: one line, quotes and ampersands escaped. */
function panelAttribute(value: string): string {
  return foldAgentOneLineText(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// One line whatever the call holds: a value is folded and cut (elide), and
// the tool's name and an input's key (a runtime's, an MCP server's, the
// model's own) are folded too, so nothing of a call starts a line of the
// panel (columnZeroGuard.test.ts).
function callForm(action: TranscriptAction, valueWidth = 44): string {
  const parts = Object.entries(action.input)
    .filter(([key]) => key !== "description")
    .map(([key, value]) => `${foldAgentOneLineText(key)}=${elide(typeof value === "string" ? value : JSON.stringify(value ?? ""), valueWidth)}`);
  return `${foldAgentOneLineText(String(action.tool))}(${parts.join(" ")})`;
}

/** The raft CLI's display clock ("YYYY-MM-DD HH:MM:SSZ"). Every timestamp
 * the panel renders itself uses this one format, so action lines, sent lines
 * and received messages cross-reference without translation. */
function cliClock(ts: string | null): string | null {
  if (!ts || !Number.isFinite(Date.parse(ts))) return null;
  return new Date(ts).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

function actionLine(action: TranscriptAction): string {
  const mark = !action.ok ? " !" : action.mutating ? " *" : "  ";
  const result = action.result ? ` → ${elide(action.result, 60)}` : "";
  // Dated in the same clock as the messages section: undated action lines
  // left a judge unable to tell which daily-maintenance cycle was current
  // (R2 bench, b0), and a second format would reintroduce the clock-style
  // mismatch fixed in R3.
  const when = cliClock(action.ts);
  return `s${String(action.i).padEnd(5)}${mark} ${when ? `${when} ` : ""}${callForm(action)}${result}`;
}

/** Read the transcript tail as JSONL lines (partial first record dropped). */
export async function readTranscriptTailLines(
  transcriptPath: string,
  tailBytes: number,
): Promise<string[] | null> {
  let text: string;
  let droppedHead = false;
  try {
    const info = await stat(transcriptPath);
    const readStart = Math.max(0, info.size - tailBytes);
    droppedHead = readStart > 0;
    const fd = await open(transcriptPath, "r");
    try {
      const buffer = Buffer.alloc(info.size - readStart);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await fd.read(buffer, bytesRead, buffer.length - bytesRead, readStart + bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  } catch {
    return null;
  }
  const lines = text.split("\n");
  if (droppedHead) lines.shift(); // partial first record in a mid-file window
  return lines;
}

/** Parse the transcript tail into ordered tool actions (call + result). */
export async function parseTranscriptActions(
  transcriptPath: string,
  tailBytes: number = TRANSCRIPT_TAIL_BYTES,
): Promise<TranscriptAction[]> {
  const lines = await readTranscriptTailLines(transcriptPath, tailBytes);
  if (lines === null) return [];

  const calls = new Map<string, { tool: string; input: Record<string, unknown>; ts: string | null }>();
  const results = new Map<string, { text: string; isError: boolean }>();
  const order: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = record.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    if (record.type === "assistant") {
      for (const block of content) {
        if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use") {
          const b = block as Record<string, unknown>;
          const id = typeof b.id === "string" ? b.id : null;
          if (!id) continue;
          calls.set(id, {
            tool: typeof b.name === "string" ? b.name : "?",
            input: (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>,
            ts: typeof record.timestamp === "string" ? record.timestamp : null,
          });
          order.push(id);
        }
      }
    } else if (record.type === "user") {
      for (const block of content) {
        if (block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result") {
          const b = block as Record<string, unknown>;
          const id = typeof b.tool_use_id === "string" ? b.tool_use_id : null;
          if (!id) continue;
          const value = b.content;
          const resultText = typeof value === "string"
            ? value
            : Array.isArray(value)
              ? value.map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).text ?? "") : "")).join(" ")
              : "";
          results.set(id, { text: resultText, isError: b.is_error === true });
        }
      }
    }
  }

  const actions: TranscriptAction[] = [];
  order.forEach((id, index) => {
    const call = calls.get(id);
    if (!call) return;
    const result = results.get(id) ?? { text: "", isError: false };
    const command = typeof call.input.command === "string" ? call.input.command : "";
    actions.push({
      i: index,
      tool: call.tool,
      input: call.input,
      result: result.text,
      ok: !(result.isError || FAIL_RE.test(result.text.slice(0, 400))),
      mutating: call.tool === "Edit" || call.tool === "Write" || MUTATING_RE.test(command),
      ts: call.ts,
    });
  });
  return actions;
}

/** The agent's own last assistant text of one turn (warm panel, §6.5). */
export interface PanelNote {
  at: string | null;
  text: string;
}

export interface PanelTodoItem {
  text: string;
  /** Normalized: `pending`, `in_progress`, `completed`, or the runtime's own word. */
  status: string;
}

/** The agent's latest todo / plan list (warm panel, §6.5): open items only, and how many there were in all. */
export interface PanelTodos {
  at: string | null;
  open: PanelTodoItem[];
  total: number;
}

const CLOSED_TODO_STATUSES = new Set(["completed", "complete", "done", "deleted", "cancelled", "canceled"]);

/** `inProgress` / `in-progress` / `IN_PROGRESS` all read `in_progress`. */
export function normalizeTodoStatus(status: unknown): string {
  if (typeof status !== "string" || !status.trim()) return "pending";
  return status.trim().replace(/([a-z])([A-Z])/g, "$1_$2").replace(/[-\s]+/g, "_").toLowerCase();
}

/**
 * A todo / plan list from its items (any of `content`, `text`, `step`,
 * `subject`, `title` names an item; `status` its state): open items kept in
 * list order. Null when nothing in it is an item.
 */
export function todosFromItems(items: unknown, at: string | null): PanelTodos | null {
  const all = todoItems(items);
  return all ? openTodos(all, at) : null;
}

/** A list's items in order (see `todosFromItems`); null when the value is not a list of items. */
export function todoItems(items: unknown): PanelTodoItem[] | null {
  if (!Array.isArray(items)) return null;
  const all: PanelTodoItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const text = [record.content, record.text, record.step, record.subject, record.title].find((value) => typeof value === "string" && value.trim());
    if (typeof text !== "string") continue;
    all.push({ text: text.trim(), status: normalizeTodoStatus(record.status) });
  }
  return all.length > 0 || items.length === 0 ? all : null;
}

/** The open items of a whole list. */
export function openTodos(all: readonly PanelTodoItem[], at: string | null): PanelTodos {
  return { at, open: all.filter((item) => !CLOSED_TODO_STATUSES.has(item.status)), total: all.length };
}

const TASK_CREATED_RE = /\bTask #?([\w-]+) created\b/;

/**
 * The warm panel's working state from a Claude transcript tail (§6.5): the
 * last assistant text of each of the last turns, and the latest todo list
 * (TodoWrite's whole list, or the TaskCreate / TaskUpdate tools' tasks,
 * whichever changed last). Notes are of the last 2 turns that had text: a
 * turn ends where the agent's own text was the last thing in the session and
 * a user prompt follows it (or at an interrupt). A prompt that lands while the
 * turn is still running (after a tool call or its result: a message the
 * daemon wrote into a busy turn, a steer) continues that turn. Sub-agent
 * (sidechain), meta and compact-summary records are not the agent's own and
 * are skipped.
 */
export async function collectClaudeWorkingState(
  transcriptPath: string,
  tailBytes: number = TRANSCRIPT_TAIL_BYTES,
): Promise<{ notes: PanelNote[]; todos: PanelTodos | null }> {
  const lines = await readTranscriptTailLines(transcriptPath, tailBytes);
  if (lines === null) return { notes: [], todos: null };
  const notes: PanelNote[] = [];
  // The turn's latest text; `open` until a tool call follows it.
  const turn: { note: (PanelNote & { messageId: string | null; open: boolean }) | null } = { note: null };
  const endTurn = () => {
    if (turn.note && turn.note.text.trim()) notes.push({ at: turn.note.at, text: turn.note.text.trim() });
    turn.note = null;
  };
  let todoWrite: { order: number; todos: PanelTodos | null } | null = null;
  const tasks = new Map<string, PanelTodoItem>();
  let tasksOrder = -1;
  let tasksAt: string | null = null;
  const pendingCreates = new Map<string, { subject: string; status: string }>();
  // What the main chain said last: a prompt ends the turn only after the agent's own text.
  let lastSaid: "assistant_text" | "assistant_tool" | "tool_result" | "prompt" | null = null;
  const prompt = (text: string) => {
    if (/^\s*\[Request interrupted/.test(text)) {
      endTurn();
      lastSaid = null;
      return;
    }
    if (lastSaid === null || lastSaid === "assistant_text") endTurn();
    lastSaid = "prompt";
  };
  let order = 0;
  for (const line of lines) {
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.isSidechain === true || record.isCompactSummary === true || record.isMeta === true) continue;
    order += 1;
    const ts = typeof record.timestamp === "string" ? record.timestamp : null;
    const message = record.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (record.type === "user") {
      if (typeof content === "string") {
        if (content.trim()) prompt(content);
        continue;
      }
      if (!Array.isArray(content)) continue;
      let toolResult = false;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "tool_result") continue;
        toolResult = true;
        const id = typeof b.tool_use_id === "string" ? b.tool_use_id : null;
        const create = id ? pendingCreates.get(id) : undefined;
        if (!id || !create) continue;
        pendingCreates.delete(id);
        const value = b.content;
        const text = typeof value === "string"
          ? value
          : Array.isArray(value) ? value.map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).text ?? "") : "")).join(" ") : "";
        const taskId = TASK_CREATED_RE.exec(text)?.[1];
        if (!taskId || b.is_error === true) continue;
        tasks.set(taskId, { text: create.subject, status: create.status });
        tasksOrder = order;
        tasksAt = ts;
      }
      if (toolResult) {
        lastSaid = "tool_result";
        continue;
      }
      const promptText = content
        .map((block) => (block && typeof block === "object" && (block as Record<string, unknown>).type === "text" ? String((block as Record<string, unknown>).text ?? "") : ""))
        .join("\n");
      if (promptText.trim()) prompt(promptText);
      continue;
    }
    if (record.type !== "assistant" || !Array.isArray(content)) continue;
    const messageId = typeof message?.id === "string" ? message.id : null;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        // Claude Code writes one record per content block: consecutive text
        // blocks of one assistant message are one text.
        const current = turn.note;
        if (current && current.open && messageId !== null && current.messageId === messageId) current.text += `\n\n${b.text}`;
        else turn.note = { at: ts, text: b.text, messageId, open: true };
        lastSaid = "assistant_text";
      } else if (b.type === "tool_use") {
        if (turn.note) turn.note.open = false;
        lastSaid = "assistant_tool";
        const input = (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>;
        const id = typeof b.id === "string" ? b.id : null;
        if (b.name === "TodoWrite") {
          todoWrite = { order, todos: todosFromItems(input.todos, ts) };
        } else if (b.name === "TaskCreate" && id && typeof input.subject === "string") {
          pendingCreates.set(id, { subject: input.subject, status: normalizeTodoStatus(input.status) });
        } else if (b.name === "TaskUpdate" && (typeof input.taskId === "string" || typeof input.taskId === "number")) {
          const taskId = String(input.taskId);
          const existing = tasks.get(taskId);
          const status = input.status === undefined ? existing?.status ?? "pending" : normalizeTodoStatus(input.status);
          // A task this tail never saw created (its create is older) changes
          // nothing known, so it never hides a newer TodoWrite list.
          let changed = false;
          if (status === "deleted") changed = tasks.delete(taskId);
          else if (existing || typeof input.subject === "string") {
            tasks.set(taskId, { text: typeof input.subject === "string" ? input.subject : existing!.text, status });
            changed = true;
          }
          if (changed) {
            tasksOrder = order;
            tasksAt = ts;
          }
        }
      }
    }
  }
  endTurn();
  let todos: PanelTodos | null = null;
  if (todoWrite && todoWrite.order > tasksOrder) todos = todoWrite.todos;
  else if (tasksOrder >= 0) {
    todos = tasks.size > 0 ? openTodos([...tasks.values()], tasksAt) : null;
  }
  return { notes: notes.slice(-WARM_NOTES_MAX), todos };
}

/** One message the retired session saw or sent. Received messages keep the
 * raft CLI's own display rendering VERBATIM (`[target=… msg=… time=…] @… : …`)
 * — the format agents already read every day — so the panel splices rather
 * than re-renders. Only sent messages are synthesized (the transcript holds
 * the send command, not a display form). */
export interface PanelMessage {
  /** The display text, ready to splice into the panel. */
  raw: string;
  /** `msg=` id when present; dedupe key. */
  msgId: string | null;
  /** Parsed `time=` attribute (or send timestamp); sort key. */
  ts: string | null;
  self: boolean;
}

const SEND_COMMAND_RE = /\braft\s+message\s+send\b/;
const TASK_REPLY_PREFIX_RE = /^\s*raft\s+task\s+reply\b/;
const TASK_REPLY_HEREDOC_RE = /<<-?\s*['"]?([A-Za-z_]\w*)['"]?[^\n]*\n([\s\S]*?)\n\1(?:\s|$)/;
/** Matches a confirmed commit from `raft message send` or `raft task reply` (including `queued` when a mention is unresolved). */
export const RAFT_DELIVERED_SEND_RE = /\b(?:Message|Reply) (?:sent|queued)\b/;
/**
 * Commands whose whole output is a raft CLI listing of received messages as
 * `[target=…]` lines: `raft message check`, `raft message read`,
 * `raft inbox read`, and `raft task read` (a task ref as the one positional
 * argument). One line, plain flags and refs only, no `$`, backtick, quote
 * nesting, `;`, `|`, `&` or newline, so nothing else can print into the output.
 * Any other tool output (a file, a web page, another program, a pipeline
 * around the CLI) is never read for messages: a line in it can look like a
 * header without being one.
 */
const RAFT_MESSAGE_READER_COMMAND_RE = /^[ \t]*raft[ \t]+(?:message[ \t]+(?:check|read)|inbox[ \t]+read|task[ \t]+read)(?:[ \t]+(?:--?[\w-]+(?:[ =](?:"[\w#:@.~ -]+"|'[\w#:@.~ -]+'|[\w#:@.~-]+))?|"[\w#:@.~-]+"|'[\w#:@.~-]+'|[\w#:@.~-]+))*[ \t]*(?:2>&1[ \t]*)?$/;

/** Whether a command's whole output is a raft CLI listing of received messages. */
export function isRaftMessageReaderCommand(command: string): boolean {
  return RAFT_MESSAGE_READER_COMMAND_RE.test(command);
}

const READER_SUBCOMMAND_RE = /^[ \t]*raft[ \t]+(message[ \t]+(?:check|read)|inbox[ \t]+read|task[ \t]+read)\b/;
const READER_VALUE_FLAGS = new Set(["--target", "-t", "--channel", "--number", "-n", "--peer-kind", "--before", "--after", "--around", "--limit", "--view", "--cursor"]);
const TASK_REPLY_VALUE_FLAGS = new Set(["--target", "-t", "--channel", "--number", "-n", "--peer-kind", "--attachment-id", "--mention", "--message", "--body"]);
/** Keeps `--flag="a b"` / `--flag='a b'` as a single token so whitespace inside a quoted flag value is never split. */
const CLI_TOKEN_RE = /(?:--?[\w-]+=)?(?:"[^"]*"|'[^']*'|\S+)/g;

function unquoteCliToken(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function validSingleTokenTarget(value: string | null | undefined): string | null {
  if (!value || /[\s\]]/.test(value)) return null;
  return value;
}

function parseTargetAndNumber(
  rest: string,
  valueFlags: ReadonlySet<string>,
  positionalIsTaskRef: boolean,
): string | null {
  const tokens: string[] = [];
  for (const match of rest.matchAll(CLI_TOKEN_RE)) {
    tokens.push(match[0]);
  }
  let targetFlag: string | null = null;
  let numberFlag: string | null = null;
  let positional: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const eq = token.startsWith("-") ? token.indexOf("=") : -1;
    const flagName = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? unquoteCliToken(token.slice(eq + 1)) : null;
    if (flagName === "--target" || flagName === "-t" || flagName === "--channel") {
      const val = inlineValue ?? (i + 1 < tokens.length ? unquoteCliToken(tokens[++i]!) : null);
      targetFlag = validSingleTokenTarget(val);
      if (targetFlag === null) return null;
      continue;
    }
    if (flagName === "--number" || flagName === "-n") {
      const val = inlineValue ?? (i + 1 < tokens.length ? unquoteCliToken(tokens[++i]!) : null);
      numberFlag = validSingleTokenTarget(val);
      continue;
    }
    if (eq > 0) continue;
    if (valueFlags.has(flagName)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    if (positionalIsTaskRef && positional === null) {
      positional = validSingleTokenTarget(unquoteCliToken(token));
    }
  }
  if (positionalIsTaskRef) {
    if (positional) return positional;
    if (targetFlag && numberFlag) {
      const num = numberFlag.replace(/^#/, "");
      return /^\d+$/.test(num) ? `${targetFlag}:#${num}` : null;
    }
    return null;
  }
  return targetFlag;
}

/**
 * Extract the target named by a verified `raft message read`, `raft inbox read`,
 * or `raft task read` command, so numbered history rows (`[1/4 seq=… msg=…]`)
 * can be attributed to their conversation target. Returns null if the command is
 * not a safe reader command or names no valid target.
 */
export function raftMessageReaderTarget(command: string): string | null {
  if (!isRaftMessageReaderCommand(command)) return null;
  const sub = READER_SUBCOMMAND_RE.exec(command);
  if (!sub) return null;
  const isTaskRead = /^task[ \t]+read$/.test(sub[1]!);
  const rest = command.slice(sub[0].length).replace(/[ \t]+2>&1[ \t]*$/, "");
  return parseTargetAndNumber(rest, READER_VALUE_FLAGS, isTaskRead);
}

/**
 * Numbered history row printed by `raft message read` and `raft task read`
 * (`formatAgentHistoryMessageLine`): `[1/4 seq=42 msg=<uuid> time=… type=…] `.
 * Used ONLY on verified reader command outputs where the command supplies the target.
 */
const RAFT_HISTORY_ROW_PREFIX_RE = /^\[\d+\/\d+ seq=(?:\d+|-) msg=([0-9a-f]{8})(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})? (?=time=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z type=(?:human|agent|system|third_party_app)(?: [^\]\n]*)?\] )/;

function formatSentPanelMessage(targetName: string, body: string, ts: string | null): PanelMessage | null {
  const trimmed = body.trim();
  if (trimmed.length === 0) return null;
  // The CLI display clock, not raw transcript ISO: a sent line whose clock
  // format differs from its received neighbors reads as a timezone mismatch
  // and makes a correct interleave look mis-sorted (R2 bench, b0).
  const displayTs = cliClock(ts) ?? ts;
  // Only the reconstructed body (and the target token) are ours to prefix.
  // Received lines elsewhere in this panel are copied from earlier tool output
  // that the CLI already rendered; prefixing them again would double the
  // marker and would not repair pre-fix lines (HaoHao, task #362 review).
  return {
    raw: `[target=${indentAgentBodyContinuationLines(targetName)}${displayTs ? ` time=${displayTs}` : ""}] you sent: ${indentAgentBodyContinuationLines(trimmed)}`,
    msgId: null,
    ts,
    self: true,
  };
}

/** Extract the target and heredoc body of a `raft task reply "<ref>" <<'EOF'` command. */
export function parseTaskReplyMessage(
  command: string,
  ts: string | null,
): { target: string; message: PanelMessage | null } | null {
  const prefix = TASK_REPLY_PREFIX_RE.exec(command);
  if (!prefix) return null;
  const firstLineEnd = command.indexOf("\n");
  const headLine = (firstLineEnd === -1 ? command : command.slice(0, firstLineEnd)).slice(prefix[0].length);
  const beforeRedirect = headLine.replace(/\s*<<-?.*$/, "").replace(/[ \t]+2>&1[ \t]*$/, "");
  const target = parseTargetAndNumber(beforeRedirect, TASK_REPLY_VALUE_FLAGS, true);
  if (!target || target.includes("$")) return null;
  const body = TASK_REPLY_HEREDOC_RE.exec(command)?.[2] ?? null;
  const message = body !== null ? formatSentPanelMessage(target, body, ts) : null;
  return { target, message };
}

/** Extract the `[target=…]` identifier from a rendered panel message, if present. */
export function messageTargetOf(message: Pick<PanelMessage, "raw">): string | null {
  return /^\[target=([^\s\]]+)/.exec(message.raw)?.[1] ?? null;
}
const MSG_ATTR_RE = /\bmsg=([\w-]+)/;
const TIME_ATTR_RE = /\btime=([0-9T:\- ]+Z?)/;
/** Ephemeral system chrome: reminder firings and catch-up notices describe a
 * past MOMENT, not durable conversation — a stale copy near the bottom of the
 * scrollback reads as a live obligation (top misdirection in the gold bench).
 * Informative system messages (task assignments etc.) stay. */
const EPHEMERAL_SYSTEM_RE = /@system[^\n]*(reminder|Next iteration|catch-?up)|^\[system reminder/im;

/**
 * How much of a message chunk to keep when it is cut at `max` characters:
 * `max`, or less when that falls inside an attached frame, which is then left
 * out whole (its header never stands without its content, nor half a header).
 * A chunk whose header does not say `frames=1` has none: it is cut at `max`,
 * as before.
 */
export function messageChunkCutLength(raw: string, max: number): number {
  if (raw.length <= max) return raw.length;
  const lines = raw.split("\n");
  if (!raftMessageHeaderHasFrames(lines[0]!)) return max;
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  for (let index = 1; index < lines.length && starts[index]! <= max;) {
    // Only the lines a frame takes are used here, never what it names: no sender to check `who` against.
    const run = readRaftAttached(lines, index, { sender: null });
    if (!run) {
      index++;
      continue;
    }
    for (const unit of run.units) {
      const end = unit.end < lines.length ? starts[unit.end]! - 1 : raw.length;
      if (starts[unit.start]! <= max && max < end) return starts[unit.start]! - 1;
    }
    index = run.end;
  }
  return max;
}

const NON_MEMBER_MENTION_GUIDANCE = formatAgentReplyAffordance({ non_member_mention: true });
/**
 * The lines Raft itself prints under a received message, besides its body's
 * `  │ ` lines (formatIncomingMessage, formatAgentMessageLine): the `card:`
 * label, the edited-task projection, the `  · ` reactions and card-state
 * lines, the `  (…)` Worker lines, and the non-member mention guidance. The
 * `payload:` label and its JSON, and attached frames, are followed in
 * parseMessageChunks. Any other line ends the message: it is not part of it.
 * (A channel-mute hint line is Server copy with no fixed shape, so it is not
 * kept.)
 */
function isRaftMessageFollowOnLine(line: string): boolean {
  return line.startsWith(AGENT_BODY_CONTINUATION_PREFIX)
    || line === "card:"
    || line.startsWith("  · reactions: ")
    || line.startsWith("  · card: ")
    || (line.startsWith("  (") && line.endsWith(")"))
    || /^\[task (?:#\d+ )?edited[^\]\n]*; the text above is the original\]$/.test(line)
    || line.startsWith("Current title: ")
    || line.startsWith("Current description: ")
    || (NON_MEMBER_MENTION_GUIDANCE.length > 0 && line === NON_MEMBER_MENTION_GUIDANCE);
}

/** A chunk takes at most this many lines; the line that would pass it ends the chunk. */
const MESSAGE_CHUNK_MAX_LINES = 80;

/**
 * Split text into per-message chunks, each kept verbatim. A chunk starts at a
 * received message's header line and takes only the lines Raft prints under
 * one (isRaftMessageFollowOnLine, a `payload:` label's JSON, and,
 * when the header says `frames=1`, attached frames); the first other line
 * ends it. Under a header without the field a `[raft …]` line is such another
 * line. An attached frame (shared attachedFrames.ts) goes with its message
 * whole, its content lines and its `Download:` sentence included, or not at
 * all: one that would pass the chunk's line cap is left out with every frame
 * after it. A `│` content line under no frame is not Raft's and ends the
 * chunk. Directly under a `type=system` header that says `frames=1`, before
 * any other line of the chunk, a `  ↳ ` line is the next line of Raft's own
 * text for that message and stays in the chunk, and the frames after it are
 * still read; anywhere else the lead means nothing and such a line ends the
 * chunk as it always did. Nothing inside one of
 * Raft's blocks (the memory block, a wake panel section) is read: what stands
 * there is quoted, not delivered.
 */
export function parseMessageChunks(text: string, options?: { defaultTarget?: string | null }): PanelMessage[] {
  const defaultTarget = validSingleTokenTarget(options?.defaultTarget);
  const out: PanelMessage[] = [];
  let current: string[] | null = null;
  // Whether the current chunk's header says `frames=1`: the only thing that lets a line under it be read as a frame.
  let framed = false;
  // Whether the next line may be a later line of Raft's own (`  ↳ `): only the header and such lines stand in the chunk so far, under a framed `type=system` header.
  let raftLines = false;
  // Inside the pretty-printed JSON under `payload:`: `{`, indented lines, `}`.
  let payload: "label" | "open" | null = null;
  const finalize = () => {
    payload = null;
    raftLines = false;
    if (!current) return;
    let raw = current.join("\n").replace(/\s*No more new (?:inbox )?messages\.\s*$/, "").trimEnd();
    if (raw.length > 0
      && !/@system[^\n]*stopped following this thread/.test(raw)
      && !EPHEMERAL_SYSTEM_RE.test(raw)) {
      out.push({
        raw,
        msgId: MSG_ATTR_RE.exec(current[0]!)?.[1] ?? null,
        ts: TIME_ATTR_RE.exec(current[0]!)?.[1]?.trim() ?? null,
        self: false,
      });
    }
    current = null;
  };
  const lines = text.split("\n");
  const insideBlock = linesInsideRaftBlocks(lines);
  // Lines before this index were read as attached frames of the current chunk.
  let attachedUntil = 0;
  lines.forEach((line, index) => {
    if (index < attachedUntil) return;
    // Not inside a payload's JSON: a line there that is not the JSON's ends the chunk below.
    // Only the lines a frame takes are used here, never what it names: no sender to check `who` against.
    const attached = current && framed && payload !== "open" ? readRaftAttached(lines, index, { sender: null }) : null;
    if (current && attached) {
      payload = null;
      raftLines = false;
      attachedUntil = attached.end;
      for (const unit of attached.units) {
        if (current.length + (unit.end - unit.start) > MESSAGE_CHUNK_MAX_LINES) {
          // The rest of the run is dropped with it: nothing of it is left at column 0 for the next line to follow.
          finalize();
          return;
        }
        current.push(...lines.slice(unit.start, unit.end));
      }
      return;
    }
    if (insideBlock[index] || RAFT_BLOCK_TAG_LINE_RE.test(line)) {
      // A block of Raft's own (a fresh session's first input carries the
      // memory block and the wake panel): never a source of messages, and it
      // ends the chunk before it.
      finalize();
    } else if (RAFT_MESSAGE_HEADER_RE.test(line)) {
      finalize();
      current = [line];
      framed = raftMessageHeaderHasFrames(line);
      raftLines = raftMessageHeaderTakesRaftLines(line);
    } else if (defaultTarget && RAFT_HISTORY_ROW_PREFIX_RE.test(line)) {
      const normalized = line.replace(RAFT_HISTORY_ROW_PREFIX_RE, (_match, shortId: string) => `[target=${defaultTarget} msg=${shortId} `);
      if (RAFT_MESSAGE_HEADER_RE.test(normalized)) {
        finalize();
        current = [normalized];
        framed = raftMessageHeaderHasFrames(normalized);
        raftLines = raftMessageHeaderTakesRaftLines(normalized);
      } else {
        finalize();
      }
    } else if (!current || current.length >= MESSAGE_CHUNK_MAX_LINES) {
      finalize();
    } else if (raftLines && agentRaftLineText(line) !== null) {
      current.push(line);
    } else if (payload === "label" && line === "{") {
      raftLines = false;
      payload = "open";
      current.push(line);
    } else if (payload === "open" && (line === "}" || line.startsWith("} [") || line.startsWith("  "))) {
      // The JSON ends at `}`; a delivered event's suffixes (` [1 attachment: …]`) follow it on that line.
      if (line.startsWith("}")) payload = null;
      current.push(line);
    } else if (line === "payload:") {
      raftLines = false;
      payload = "label";
      current.push(line);
    } else if (isRaftMessageFollowOnLine(line)) {
      raftLines = false;
      payload = null;
      current.push(line);
    } else {
      // Not a line Raft prints under a message (a blank line, the listing's
      // trailer, the next section of the input, another program's output).
      finalize();
    }
  });
  finalize();
  return out;
}

/** Extract the sent body from a `raft message send` command string: heredoc
 * first (the CLI guide recommends it; the delimiter line may carry a trailing
 * pipeline, `<<'SLOCKMSG' 2>&1 | tail -8`), then the longest quoted argument.
 * Returns null when the command carries no body at all (e.g. a bare
 * `--send-draft` resend, whose body lives in the guard-blocked attempt). */
export function parseSentMessage(command: string, ts: string | null): PanelMessage | null {
  const target = /--target[=\s]+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  if (!target) return null;
  // An unexpanded shell variable as the target means the transcript cannot
  // tell us who received it — and the surrounding compound command's quoted
  // strings (grep patterns, echoes) are then the only body candidates.
  if ((target[1] ?? target[2] ?? target[3] ?? "").includes("$")) return null;
  // A draft resend never carries a new body; quoted strings elsewhere in a
  // compound command (`…; echo "---"; raft inbox check`) must not be mistaken
  // for one.
  if (/--send-draft\b/.test(command)) return null;
  let body: string | null = null;
  const heredoc = /<<-?\s*['"]?([A-Za-z_][\w]*)['"]?[^\n]*\n([\s\S]*?)\n\1(?:\s|$)/.exec(command);
  if (heredoc) {
    body = heredoc[2]!;
  } else {
    // Scan only the send invocation itself, not later commands in a pipeline:
    // cut at the first unquoted `;`, `|`, or newline (a grep pattern after a
    // pipe is a convincing fake body).
    let cut = command.slice(command.search(SEND_COMMAND_RE));
    let quote: string | null = null;
    for (let i = 0; i < cut.length; i += 1) {
      const ch = cut[i]!;
      if (quote) {
        if (ch === quote) quote = null;
        else if (ch === "\\" && quote === '"') i += 1;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ";" || ch === "|" || ch === "\n") {
        cut = cut.slice(0, i);
        break;
      }
    }
    const sendSegment = cut.replace(target[0], "");
    let longest = "";
    for (const match of sendSegment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
      const candidate = match[1] ?? match[2] ?? "";
      if (candidate.length > longest.length) longest = candidate;
    }
    body = longest.length > 0 ? longest : null;
  }
  if (body === null) return null;
  const targetName = target[1] ?? target[2] ?? target[3] ?? "?";
  return formatSentPanelMessage(targetName, body, ts);
}

/**
 * Reconstruct the messages the retired session recently saw or sent, from its
 * transcript tail: `raft message check/read/search` tool results, message
 * bodies carried by wake inputs, and `raft message send` commands (rendered
 * first-person). Deduplicated by message id, newest `max` kept, transcript
 * order preserved. A lossy view by construction — the section header says so.
 */
export async function collectRecentMessages(
  transcriptPath: string,
  max: number,
  tailBytes: number = MESSAGE_SCAN_TAIL_BYTES,
  priorityTargets?: readonly string[],
): Promise<PanelMessage[]> {
  const lines = await readTranscriptTailLines(transcriptPath, tailBytes);
  if (lines === null) return [];

  // Send attempts pair with their tool results: a guard-blocked attempt holds
  // the body, the follow-up `--send-draft` confirms delivery. Only confirmed
  // sends are listed as the agent's own words.
  const sendAttempts = new Map<string, { message: PanelMessage | null; target: string | null; discard?: boolean }>();
  // Tool calls whose output may list received messages (isRaftMessageReaderCommand),
  // mapped to the target named on the command line (if any) for numbered history rows.
  const messageReadCalls = new Map<string, string | null>();
  const pendingDraftByTarget = new Map<string, PanelMessage>();
  const found: PanelMessage[] = [];
  for (const line of lines) {
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    // A sub-agent's records, a compaction summary and the runtime's own notes
    // are not what Raft delivered: no message is read from them.
    if (record.isSidechain === true || record.isCompactSummary === true || record.isMeta === true) continue;
    const ts = typeof record.timestamp === "string" ? record.timestamp : null;
    const message = record.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (record.type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object" || (block as Record<string, unknown>).type !== "tool_use") continue;
        const b = block as Record<string, unknown>;
        const id = typeof b.id === "string" ? b.id : null;
        const input = (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>;
        const command = typeof input.command === "string" ? input.command : "";
        if (!id || !command) continue;
        if (isRaftMessageReaderCommand(command)) {
          messageReadCalls.set(id, raftMessageReaderTarget(command));
          continue;
        }
        if (SEND_COMMAND_RE.test(command)) {
          const targetMatch = /--target[=\s]+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
          const target = targetMatch ? targetMatch[1] ?? targetMatch[2] ?? targetMatch[3] ?? null : null;
          sendAttempts.set(id, {
            message: parseSentMessage(command, ts),
            target,
            discard: /--discard-draft\b/.test(command),
          });
          continue;
        }
        const taskReply = parseTaskReplyMessage(command, ts);
        if (taskReply) {
          sendAttempts.set(id, {
            message: taskReply.message,
            target: taskReply.target,
          });
        }
      }
    } else if (record.type === "user") {
      const handleResult = (id: string | null, resultText: string) => {
        if (id !== null && sendAttempts.has(id)) {
          const attempt = sendAttempts.get(id)!;
          if (attempt.discard) {
            if (attempt.target) pendingDraftByTarget.delete(attempt.target);
            return;
          }
          const delivered = RAFT_DELIVERED_SEND_RE.test(resultText);
          if (attempt.message) {
            if (delivered) found.push(attempt.message);
            else if (attempt.target) pendingDraftByTarget.set(attempt.target, attempt.message);
          } else if (delivered && attempt.target) {
            // Bodyless resend (`--send-draft`): the delivered content is the
            // guard-blocked attempt pending for the same target.
            const pending = pendingDraftByTarget.get(attempt.target);
            if (pending) {
              found.push(pending);
              pendingDraftByTarget.delete(attempt.target);
            }
          }
          return;
        }
        if (id !== null && messageReadCalls.has(id)) {
          const defaultTarget = messageReadCalls.get(id) ?? null;
          if (resultText.includes("[target=") || (defaultTarget && resultText.includes(" seq="))) {
            found.push(...parseMessageChunks(resultText, defaultTarget ? { defaultTarget } : undefined));
          }
        }
      };
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "tool_result") {
            const value = b.content;
            const resultText = typeof value === "string"
              ? value
              : Array.isArray(value)
                ? value.map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).text ?? "") : "")).join("\n")
                : "";
            handleResult(typeof b.tool_use_id === "string" ? b.tool_use_id : null, resultText);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.includes("[target=")) {
            found.push(...parseMessageChunks(b.text));
          }
        }
      } else if (typeof content === "string" && content.includes("[target=")) {
        found.push(...parseMessageChunks(content));
      }
    }
  }

  return orderRecentMessages(found, max, priorityTargets);
}

/**
 * The recent-messages window from messages in encounter order, shared by the
 * transcript and the session-summary builds: deduped by message id (falling
 * back to sender side + body), longest body deciding content, sorted by the
 * messages' own timestamps, newest `max` kept (with newest messages from
 * `priorityTargets` pinned ahead of older targets when the window trims).
 */
export function orderRecentMessages(
  found: readonly PanelMessage[],
  max: number,
  priorityTargets?: readonly string[],
): PanelMessage[] {
  const limit = Math.max(0, max);
  if (limit === 0) return [];
  // Dedupe by message id (falling back to target+body), newest occurrence
  // deciding order, longest body deciding content.
  const byKey = new Map<string, { message: PanelMessage; order: number }>();
  found.forEach((message, index) => {
    const key = message.msgId ?? `${message.self}|${message.raw.slice(0, 100)}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.order = index;
      if (message.raw.length > existing.message.raw.length) existing.message = message;
    } else {
      byKey.set(key, { message, order: index });
    }
  });
  // True chronological order by the messages' own timestamps: transcript
  // encounter order lies when an old message is re-presented by a later
  // catch-up (it would sort to the bottom and read as current — the top
  // misdirection in the gold bench).
  const sortValue = (entry: { message: PanelMessage; order: number }): number => {
    const ts = entry.message.ts;
    if (ts) {
      const parsed = Date.parse(ts.includes("T") ? ts : ts.replace(" ", "T"));
      if (Number.isFinite(parsed)) return parsed;
    }
    return entry.order; // ts-less entries keep encounter order at the epoch floor
  };
  const sorted = [...byKey.values()]
    .sort((a, b) => sortValue(a) - sortValue(b) || a.order - b.order)
    .map((entry) => entry.message);
  if (sorted.length <= limit) return sorted;
  const prioritySet = priorityTargets && priorityTargets.length > 0 ? new Set(priorityTargets) : null;
  if (!prioritySet) return sorted.slice(-limit);
  const picked = new Set<number>();
  const priorityCap = Math.min(PRIORITY_TARGET_RECENT_MAX, limit);
  for (let i = sorted.length - 1; i >= 0 && picked.size < priorityCap; i -= 1) {
    const target = messageTargetOf(sorted[i]!);
    if (target !== null && prioritySet.has(target)) picked.add(i);
  }
  for (let i = sorted.length - 1; i >= 0 && picked.size < limit; i -= 1) {
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b).map((index) => sorted[index]!);
}

interface HotObject {
  name: string;
  key: string;
  last: number;
  touches: number;
  content: string | null;
  isFile: boolean;
  lastTs: string | null;
}

/** Path-like tokens in free text (commands, patches); shared with the OAR host's session summary. */
export function pathsIn(text: string): string[] {
  const out = new Set<string>();
  const re = /[\w.~@/-]*[/][\w.@/-]+|\b[\w-]+\.(?:ts|js|py|md|json|yml|yaml|toml|jsonl|sh|tsx|html|css|txt|lock)\b/g;
  for (const match of text.matchAll(re)) {
    const p = match[0].replace(/^[.,;:'"()[\]]+|[.,;:'"()[\]]+$/g, "");
    if (p.length < 4 || p.startsWith("http")) continue;
    out.add(p);
  }
  return [...out];
}

/** Objects the agent worked on: files (by path) and distinct shell commands
 * (deduplicated by shape, latest output wins). */
export function hotObjects(actions: readonly TranscriptAction[]): HotObject[] {
  const index = new Map<string, HotObject>();
  // Files only (2026-09-12): command-shape objects ("$ raft task list" dumps,
  // held-draft outputs with embedded "Next action:" affordances) were the gold
  // bench's most-cited misdirection — stale operational residue that reads as
  // an agenda. Durable working state lives in files.
  for (const action of actions) {
    const command = typeof action.input.command === "string" ? action.input.command : "";
    const filePaths = new Set<string>();
    if (typeof action.input.file_path === "string") filePaths.add(action.input.file_path);
    for (const p of pathsIn(command)) filePaths.add(p);
    let content: string | null = null;
    if (action.tool === "Read") content = action.result;
    else if (action.tool === "Write" && typeof action.input.content === "string") content = action.input.content;
    else if (action.tool === "Edit" && typeof action.input.new_string === "string") content = action.input.new_string;
    for (const filePath of filePaths) {
      // Prose containing a slash ("tool/infra", "/marketplace") and device
      // paths match the path regex; a real working file has an extension on
      // its final segment. Directories add nothing over their files.
      const lastSegment = filePath.split("/").filter(Boolean).at(-1) ?? "";
      if (filePath.startsWith("/dev/") || filePath.endsWith("/") || !lastSegment.includes(".")) continue;
      const segments = filePath.split("/").filter(Boolean);
      const key = segments.length > 1 ? segments.slice(-2).join("/") : segments[0] ?? filePath;
      const entry = index.get(key) ?? { name: filePath, key, last: 0, touches: 0, content: null, isFile: true, lastTs: null };
      entry.last = action.i;
      entry.touches += 1;
      entry.lastTs = action.ts;
      if (content) entry.content = content;
      if (filePath.startsWith("/")) entry.name = filePath;
      index.set(key, entry);
    }
  }
  return [...index.values()];
}

async function rereadFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > REREAD_FILE_MAX_BYTES) return null;
    const bytes = await readFile(filePath);
    // A binary file (an image, an archive) decodes to noise that costs the
    // panel's budget and says nothing: a NUL byte marks it, as git does.
    if (bytes.includes(0)) return null;
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}

/** A hot object with its live re-read resolved (I/O done by the collector so
 * the registered panel formatter below stays pure). */
export interface ResolvedPanelObject {
  name: string;
  touches: number;
  lastTs: string | null;
  isFile: boolean;
  /** Transcript-sourced content (last Read result / written content). */
  transcriptBody: string | null;
  /** Live file content re-read at construction time, when possible. */
  rereadBody: string | null;
  /** Touched near the session's end. Out-of-play objects render as bare
   * pointers: name and last-observed time, no body. */
  inPlay: boolean;
}

export interface PanelActiveWorker {
  name: string;
  object: string;
  since?: string | null;
}

export interface PanelActiveProcJob {
  name: string;
  command: string;
  startedAt?: string | null;
}

export interface PanelActiveState {
  workbench?: AgentStartActiveWorkbench | null;
  workers?: readonly PanelActiveWorker[];
  procJobs?: readonly PanelActiveProcJob[];
}

export function hasActiveState(state: PanelActiveState | null | undefined): boolean {
  const wb = state?.workbench;
  return Boolean(
    (wb?.tasks && wb.tasks.tasks.length > 0)
    || (wb?.actionCards && wb.actionCards.items.length > 0)
    || (wb?.reminders && wb.reminders.items.length > 0)
    || (state?.workers && state.workers.length > 0)
    || (state?.procJobs && state.procJobs.length > 0),
  );
}

/**
 * Combine Computer-local live state (Workers, `raft proc`) with the server's
 * `activeWorkbench` snapshot. When `omitTasks` is true (an empty-wake start
 * whose prompt already renders `openTasks`), drop `workbench.tasks` so the
 * panel does not repeat the same task list right above the prompt.
 */
export function buildPanelActiveState(input: {
  workers?: readonly PanelActiveWorker[];
  procJobs?: readonly PanelActiveProcJob[];
  workbench?: AgentStartActiveWorkbench | null;
  omitTasks?: boolean;
}): PanelActiveState | null {
  const wb = input.workbench;
  let workbench: AgentStartActiveWorkbench | undefined;
  if (wb) {
    const tasks = input.omitTasks ? undefined : wb.tasks;
    const actionCards = wb.actionCards;
    const reminders = wb.reminders;
    if (
      (tasks && tasks.tasks.length > 0)
      || (actionCards && actionCards.items.length > 0)
      || (reminders && reminders.items.length > 0)
    ) {
      workbench = {
        ...(tasks && tasks.tasks.length > 0 ? { tasks } : {}),
        ...(actionCards && actionCards.items.length > 0 ? { actionCards } : {}),
        ...(reminders && reminders.items.length > 0 ? { reminders } : {}),
      };
    }
  }
  const state: PanelActiveState = {
    ...(workbench ? { workbench } : {}),
    ...(input.workers && input.workers.length > 0 ? { workers: input.workers } : {}),
    ...(input.procJobs && input.procJobs.length > 0 ? { procJobs: input.procJobs } : {}),
  };
  return hasActiveState(state) ? state : null;
}

export interface ConstructedPanelInput {
  messages: PanelMessage[];
  objects: ResolvedPanelObject[];
  tail: TranscriptAction[];
  totalActions: number;
  budgetTokens: number;
  /** Targets of the triggering wake/focus messages: their newest messages are pinned first inside `<recent-messages>`. */
  priorityTargets?: readonly string[];
  /** Live authoritative state on this Computer (running Workers, `raft proc` jobs). */
  activeState?: PanelActiveState | null;
  /** The agent's own final text of a recent turn (the OAR session summary's `lastNote`); delivered to no one. */
  lastNote?: { at: string; text: string } | null;
  /** Warm path only (§6.5): the last assistant text of each of the last turns, oldest first; delivered to no one. */
  notes?: PanelNote[];
  /** Warm path only (§6.5): the agent's latest todo / plan list (open items). */
  todos?: PanelTodos | null;
  /** Warm path only (§6.5): each action line is cut at this many characters. */
  actionLineMaxChars?: number;
  /** Warm path (§6.5): the sections give way in a fixed order so the whole fits the budget (`formatWarmPanel`). */
  warm?: boolean;
}

/** A message renders IN FULL: a truncated message reads as complete and
 * invites confident mistakes, so the budget drops whole old messages instead.
 * Only a single pathological giant is cut, with an explicit marker. */
function messageLine(message: PanelMessage): string {
  // A message body may not close a panel section either.
  const raw = escapePanelClosingTags(message.raw);
  if (tokens(raw) <= MESSAGE_MAX_TOKENS) return raw;
  return `${raw.slice(0, messageChunkCutLength(raw, MESSAGE_MAX_TOKENS * 4))}\n[… truncated — read the channel for the rest]`;
}

function normalizeMessageTs(ts: string | null | undefined): string | null {
  if (!ts) return null;
  return cliClock(ts.includes("T") ? ts : ts.replace(" ", "T"));
}

interface PreparedPanelMessage {
  index: number;
  message: PanelMessage;
  line: string;
  target: string | null;
  priority: boolean;
}

function droppedTargetsFooter(
  entries: readonly PreparedPanelMessage[],
  keptIndices: ReadonlySet<number>,
): string | null {
  const keptTargets = new Set<string>();
  for (const entry of entries) {
    if (keptIndices.has(entry.index) && entry.target) keptTargets.add(entry.target);
  }
  const omitted: Array<{ target: string; ts: string | null }> = [];
  const seen = new Set<string>();
  let totalOmitted = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (keptIndices.has(entry.index) || !entry.target) continue;
    if (keptTargets.has(entry.target) || seen.has(entry.target)) continue;
    seen.add(entry.target);
    totalOmitted += 1;
    if (omitted.length < DROPPED_TARGETS_MAX) {
      omitted.push({ target: entry.target, ts: entry.message.ts });
    }
  }
  if (omitted.length === 0) return null;
  const parts = omitted.map((item) => {
    const target = foldAgentOneLineText(item.target);
    const when = normalizeMessageTs(item.ts);
    return when ? `${target} (latest ${when})` : target;
  });
  const extra = totalOmitted > omitted.length ? `, +${totalOmitted - omitted.length} more` : "";
  return escapePanelClosingTags(
    `[Not shown here, earlier messages in: ${parts.join(", ")}${extra}. To read one: raft message read --target "<conversation>"]`,
  );
}

function renderPreparedMessages(
  entries: readonly PreparedPanelMessage[],
  keptIndices: ReadonlySet<number>,
): { lines: string[]; footer: string | null } {
  const lines = entries.filter((entry) => keptIndices.has(entry.index)).map((entry) => entry.line);
  const footer = lines.length > 0 ? droppedTargetsFooter(entries, keptIndices) : null;
  return { lines, footer };
}

/**
 * Select which messages fit inside `capTokens`: when `priorityTargets` is set,
 * pin up to `PRIORITY_TARGET_RECENT_MAX` newest messages matching those targets
 * first, then fill the remaining budget chronologically from newest to oldest.
 * Any targets completely dropped for budget appear in one compact fact-only
 * footer line.
 */
export function selectRecentMessages(
  messages: readonly PanelMessage[],
  capTokens: number,
  priorityTargets?: readonly string[],
): { entries: PreparedPanelMessage[]; kept: Set<number> } {
  const prioritySet = priorityTargets && priorityTargets.length > 0 ? new Set(priorityTargets) : null;
  const entries: PreparedPanelMessage[] = messages.map((message, index) => {
    const target = messageTargetOf(message);
    return {
      index,
      message,
      line: messageLine(message),
      target,
      priority: Boolean(prioritySet && target !== null && prioritySet.has(target)),
    };
  });
  const kept = new Set<number>();
  if (entries.length === 0) return { entries, kept };
  const fits = (candidate: number): boolean => {
    const next = new Set(kept);
    next.add(candidate);
    const { lines, footer } = renderPreparedMessages(entries, next);
    const body = footer ? [...lines, footer].join("\n\n") : lines.join("\n\n");
    return tokens(body) <= capTokens;
  };
  let pickedPriority = 0;
  if (prioritySet) {
    const blockedTargets = new Set<string>();
    for (let i = entries.length - 1; i >= 0 && pickedPriority < PRIORITY_TARGET_RECENT_MAX; i -= 1) {
      const entry = entries[i]!;
      if (!entry.priority || (entry.target && blockedTargets.has(entry.target))) continue;
      if (kept.size === 0 || fits(i)) {
        kept.add(i);
        pickedPriority += 1;
      } else if (entry.target) {
        blockedTargets.add(entry.target);
      }
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (kept.has(i)) continue;
    if (kept.size === 0 || fits(i)) {
      kept.add(i);
    } else {
      break;
    }
  }
  return { entries, kept };
}

function messagesSection(lines: readonly string[], footer?: string | null): string[] {
  if (lines.length === 0) return [];
  // The note is a fact, not advice: "re-read channels for authority" was
  // cited by two of three R1 judges as inviting a history-reconstruction
  // ritual before the trigger. The panel states what it holds and stops.
  const body = footer ? [...lines, footer].join("\n\n") : lines.join("\n\n");
  return [
    '<recent-messages order="newest last" note="recent tail only; older messages not shown">',
    body,
    "</recent-messages>",
    "",
  ];
}

function activeStateSection(state: PanelActiveState | null | undefined): string[] {
  if (!hasActiveState(state)) return [];
  const workbench = state?.workbench;
  const tasks = workbench?.tasks;
  const actionCards = workbench?.actionCards;
  const reminders = workbench?.reminders;
  const workers = state?.workers ?? [];
  const procJobs = state?.procJobs ?? [];
  const hasServerState = Boolean(
    (tasks && tasks.tasks.length > 0)
    || (actionCards && actionCards.items.length > 0)
    || (reminders && reminders.items.length > 0),
  );
  const note = hasServerState ? "live state right now" : "live state on this Computer right now";
  const lines = [`<active-state note="${note}">`];
  if (tasks && tasks.tasks.length > 0) {
    lines.push("tasks assigned to you:");
    const shown = tasks.tasks.slice(0, ACTIVE_STATE_MAX_ITEMS);
    for (const task of shown) {
      const ref = elide(maskSecrets(task.ref), 64);
      const title = elide(maskSecrets(task.title), 100);
      lines.push(quotePanelObjectBody(`${ref} [${task.status}] ${title}`));
    }
    const extraTasks = Math.max(0, tasks.more) + (tasks.tasks.length - shown.length);
    if (extraTasks > 0) {
      lines.push(`more: ${extraTasks} ${extraTasks === 1 ? "open task" : "open tasks"}. List them: raft task list --mine`);
    }
  }
  if (actionCards && actionCards.items.length > 0) {
    lines.push("cards you sent, not answered yet:");
    const shown = actionCards.items.slice(0, ACTIVE_STATE_MAX_ITEMS);
    for (const card of shown) {
      const shortId = elide(maskSecrets(card.shortId), 16);
      const type = elide(maskSecrets(card.type), 48);
      const conv = card.conversation ? ` in ${elide(maskSecrets(card.conversation), 64)}` : "";
      const meta: string[] = [];
      if (card.waitsOn) meta.push(`waiting on ${elide(maskSecrets(card.waitsOn), 48)}`);
      const sent = normalizeMessageTs(card.createdAt);
      if (sent) meta.push(`sent ${sent}`);
      const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      lines.push(quotePanelObjectBody(`${shortId} · ${type}${conv}${suffix}`));
    }
    if (actionCards.hasMore || actionCards.items.length > shown.length) {
      lines.push("more: open cards. List them: raft action list");
    }
  }
  if (reminders && reminders.items.length > 0) {
    lines.push("reminders due within 24h:");
    const shown = reminders.items.slice(0, ACTIVE_STATE_MAX_ITEMS);
    for (const reminder of shown) {
      const shortId = elide(maskSecrets(reminder.shortId), 16);
      const when = normalizeMessageTs(reminder.fireAt) ?? elide(maskSecrets(reminder.fireAt), 32);
      const timing = reminder.overdue ? `overdue since ${when}` : `due ${when}`;
      const summary = elide(maskSecrets(reminder.summary), 100);
      lines.push(quotePanelObjectBody(`${shortId} · ${timing} — ${summary}`));
    }
    if (reminders.hasMore || reminders.items.length > shown.length) {
      lines.push("more: reminders. List them: raft reminder list");
    }
  }
  if (workers.length > 0) {
    lines.push("workers:");
    const shown = workers.slice(0, ACTIVE_STATE_MAX_ITEMS);
    for (const worker of shown) {
      const name = elide(maskSecrets(worker.name), 32);
      const object = elide(maskSecrets(worker.object), 80);
      const since = normalizeMessageTs(worker.since);
      lines.push(quotePanelObjectBody(`${name} · ${object}${since ? ` (since ${since})` : ""}`));
    }
    const extraWorkers = workers.length - shown.length;
    if (extraWorkers > 0) {
      lines.push(`more: ${extraWorkers} ${extraWorkers === 1 ? "Worker" : "Workers"}. List them: raft worker list`);
    }
  }
  if (procJobs.length > 0) {
    lines.push("proc jobs:");
    const shown = procJobs.slice(0, ACTIVE_STATE_MAX_ITEMS);
    for (const job of shown) {
      const name = elide(maskSecrets(job.name), 48);
      const command = elide(maskSecrets(job.command), 64);
      const started = normalizeMessageTs(job.startedAt);
      lines.push(quotePanelObjectBody(`${name} · ${command}${started ? ` (since ${started})` : ""}`));
    }
    const extraJobs = procJobs.length - shown.length;
    if (extraJobs > 0) {
      lines.push(`more: ${extraJobs} ${extraJobs === 1 ? "job" : "jobs"}. List them: raft proc list`);
    }
  }
  lines.push("</active-state>", "");
  return lines;
}

function lastNoteSection(lastNote: ConstructedPanelInput["lastNote"]): string[] {
  if (!lastNote || !lastNote.text.trim()) return [];
  // Dated and stated as a fact, no advice: an old note's "next I'll do X"
  // reads as a live agenda otherwise (the residue the objects section
  // guards against), so the reader sees when it was written and that no
  // one received it, and judges it against what came after.
  const written = cliClock(lastNote.at);
  let text = lastNote.text.trim();
  if (tokens(text) > LAST_NOTE_CAP_TOKENS) text = `${text.slice(0, LAST_NOTE_CAP_TOKENS * 4)}\n[… truncated]`;
  return [
    `<last-note${written ? ` written="${written}"` : ""} note="your own text at the end of a turn; delivered to no one">`,
    quotePanelObjectBody(text),
    "</last-note>",
    "",
  ];
}

function notesSection(notes: readonly PanelNote[], capChars: number): string[] {
  if (notes.length === 0) return [];
  // As the last note: dated facts, no advice. Each is the agent's own last
  // text of one turn (narration before a tool call included: a warm stop
  // cuts work in progress), so the reader sees where it left off.
  const lines = ['<last-notes order="oldest first" note="your own last text of each of your last turns; delivered to no one">'];
  for (const note of notes) {
    const written = cliClock(note.at);
    const text = maskSecrets(note.text.trim());
    const truncated = text.length > capChars;
    lines.push(
      `<turn-note${written ? ` written="${written}"` : ""}>`,
      quotePanelObjectBody(text.slice(0, capChars)) + (truncated ? "\n[… truncated]" : ""),
      "</turn-note>",
    );
  }
  lines.push("</last-notes>", "");
  return lines;
}

function todosSection(todos: PanelTodos | null | undefined, maxItems: number): string[] {
  if (!todos || todos.open.length === 0 || maxItems <= 0) return [];
  const written = cliClock(todos.at);
  const shown = todos.open.slice(0, maxItems);
  const items = shown.map((item) => `- [${elide(item.status, 24)}] ${elide(maskSecrets(item.text), WARM_TODO_ITEM_MAX_CHARS)}`);
  if (todos.open.length > shown.length) items.push(`[… ${todos.open.length - shown.length} more open items]`);
  return [
    `<open-todos${written ? ` written="${written}"` : ""} open="${todos.open.length} of ${todos.total}" note="your own todo list as you last wrote it; open items only">`,
    quotePanelObjectBody(items.join("\n")),
    "</open-todos>",
    "",
  ];
}

function actionsSection(tail: readonly TranscriptAction[], totalActions: number, lineCap: number | undefined): string[] {
  return [
    `<recent-actions span="${tail.length} of ${totalActions}" order="oldest first">`,
    ...tail.map((action) => {
      const line = actionLine(action);
      return lineCap !== undefined && line.length > lineCap ? `${line.slice(0, lineCap - 1)}…` : line;
    }),
    "</recent-actions>",
  ];
}

/** The objects section within `left` tokens (an estimate: line prefixes and joins may run a little over). */
function objectsSection(objects: readonly ResolvedPanelObject[], budgetLeft: number): string[] {
  let left = budgetLeft;
  const objectLines: string[] = ["<objects-in-play>"];
  for (const object of objects.slice(0, MAX_PANEL_OBJECTS)) {
    if (left <= 80) break;
    const withheld = isSensitivePath(object.name);
    if (!object.inPlay || withheld) {
      // Bare pointer, no body, no advice: hours-old note files carry
      // imperative residue ("Next step: …") that reads as a live agenda. A
      // secret file is named, never shown, whichever source holds its body.
      const pointer = `<object name="${panelAttribute(object.name)}" touched="${object.touches}x"`
        + `${object.lastTs ? ` last-observed="${object.lastTs}"` : ""}${withheld ? ` note="${WITHHELD_NOTE}"` : ""}/>`;
      objectLines.push(pointer);
      left -= tokens(pointer);
      continue;
    }
    // Masked before the cut, so a cut can't leave a value its pattern misses.
    let body = object.transcriptBody === null ? null : maskSecrets(object.transcriptBody);
    let freshness = object.lastTs ? `last observed ${object.lastTs}` : "last observed earlier";
    if (object.rereadBody !== null) {
      body = maskSecrets(object.rereadBody);
      freshness = "current — re-read just now";
    } else if (object.isFile && body) {
      freshness += "; could not re-read, may be stale";
    }
    if (!body) {
      // An in-play object with no recoverable content renders in the same
      // pointer form as an out-of-play one; an empty tag pair says nothing.
      const pointer = `<object name="${panelAttribute(object.name)}" touched="${object.touches}x"`
        + `${object.lastTs ? ` last-observed="${object.lastTs}"` : ""}/>`;
      objectLines.push(pointer);
      left -= tokens(pointer);
      continue;
    }
    const title = `<object name="${panelAttribute(object.name)}" touched="${object.touches}x" freshness="${freshness}">`;
    left -= tokens(title) + 4;
    objectLines.push(title);
    if (body) {
      const cap = object.rereadBody !== null ? OBJECT_CONTENT_CAP_TOKENS : STALE_OBJECT_BODY_CAP_TOKENS;
      const share = Math.min(cap, left);
      let clipped = body.slice(0, share * 4);
      const truncated = clipped.length < body.length;
      if (truncated) {
        // Cut on a line boundary and say so: a mid-sentence cut reads as
        // complete and manufactures an information gap (R1 bench, b5).
        const lastBreak = clipped.lastIndexOf("\n");
        if (lastBreak > clipped.length / 2) clipped = clipped.slice(0, lastBreak);
      }
      const quoted = quotePanelObjectBody(clipped) + (truncated ? "\n[… truncated]" : "");
      objectLines.push(quoted);
      left -= tokens(quoted);
    }
    objectLines.push("</object>");
  }
  objectLines.push("</objects-in-play>");
  return objectLines;
}

function renderPanel(sections: readonly string[], objectLines: readonly string[], tailSection: readonly string[]): string {
  return [...sections, ...objectLines, "", ...tailSection].join("\n");
}

/**
 * The warm panel (§6.5) within its budget. Its additions can outgrow the
 * budget the cold sections were sized for, so they give way in a fixed order
 * until the objects in play keep their floor and the whole fits: the messages
 * section is capped lower from the start, then the todo list shrinks (5 items,
 * then none), then the notes (the older one, then the newer cut to 1,000
 * characters, then none), then the action tail (12 lines), the last note, the
 * oldest messages one by one, and the action tail by halves.
 */
function formatWarmPanel(input: ConstructedPanelInput): string {
  const budget = input.budgetTokens;
  const { entries, kept } = selectRecentMessages(input.messages, WARM_MESSAGES_SECTION_CAP_TOKENS, input.priorityTargets);
  let notes = [...(input.notes ?? [])];
  let noteCap = WARM_NOTE_MAX_CHARS;
  let todoMax = WARM_TODOS_MAX;
  let tail = [...input.tail];
  let lastNote = input.lastNote ?? null;
  let activeState: PanelActiveState | null = hasActiveState(input.activeState) ? input.activeState! : null;
  const floor = input.objects.length > 0 ? Math.min(WARM_OBJECTS_FLOOR_TOKENS, Math.floor(budget / 4)) : 0;
  const dropOneMessage = (): boolean => {
    if (kept.size === 0) return false;
    // Drop oldest non-priority message first, keeping the wake/focus target's context intact longest.
    const oldestNonPriority = entries.find((entry) => kept.has(entry.index) && !entry.priority);
    if (oldestNonPriority) {
      kept.delete(oldestNonPriority.index);
      return true;
    }
    const oldestAny = entries.find((entry) => kept.has(entry.index));
    if (oldestAny) {
      kept.delete(oldestAny.index);
      return true;
    }
    return false;
  };
  const shrink = (): boolean => {
    const openTodos = input.todos?.open.length ?? 0;
    if (todoMax > 5 && openTodos > 5) todoMax = 5;
    else if (todoMax > 0 && openTodos > 0) todoMax = 0;
    else if (notes.length > 1) notes = notes.slice(1);
    else if (notes.length === 1 && noteCap > WARM_NOTE_SHRUNK_CHARS && notes[0]!.text.trim().length > WARM_NOTE_SHRUNK_CHARS) noteCap = WARM_NOTE_SHRUNK_CHARS;
    else if (notes.length === 1) notes = [];
    else if (tail.length > RECENT_ACTIONS) tail = tail.slice(-RECENT_ACTIONS);
    else if (lastNote) lastNote = null;
    else if (activeState) activeState = null;
    else if (dropOneMessage()) return true;
    else if (tail.length > 0) tail = tail.slice(Math.ceil(tail.length / 2));
    else return false;
    return true;
  };
  let text = "";
  // Each pass either fits or shrinks one step; the steps are finite.
  for (;;) {
    const { lines: messageLines, footer } = renderPreparedMessages(entries, kept);
    const sections = [
      ...messagesSection(messageLines, footer),
      ...activeStateSection(activeState),
      ...lastNoteSection(lastNote),
      ...notesSection(notes, noteCap),
      ...todosSection(input.todos, todoMax),
    ];
    const tailSection = actionsSection(tail, input.totalActions, input.actionLineMaxChars);
    let left = budget - tokens(sections.join("\n")) - tokens(tailSection.join("\n")) - 60;
    if (left < floor && shrink()) continue;
    text = renderPanel(sections, objectsSection(input.objects, left), tailSection);
    // The objects' estimate may run over: give them less until the whole fits.
    while (tokens(text) > budget && left > 80) {
      left -= tokens(text) - budget + 16;
      text = renderPanel(sections, objectsSection(input.objects, left), tailSection);
    }
    if (tokens(text) <= budget || !shrink()) return text;
  }
}

export const formatConstructedPanel = axSurface(
  "Constructed wake panel: XML-delimited sections — recent messages (verbatim CLI rendering), live local active state, objects in play with live re-read freshness, and the recent-actions tail — rendered into a token budget",
  (input: ConstructedPanelInput): string => {
    // XML section boundaries throughout: message bodies and file contents are
    // markdown themselves, so markdown headings cannot delimit them. No
    // open-loops section (removed 2026-09-12): across 1,301 real full-context
    // continuations at idle boundaries, only 20% touched a prior unresolved
    // failure in their next burst — the `!` marks in <recent-actions> keep
    // that information discoverable without front-loading it as an agenda.
    if (input.warm === true) return formatWarmPanel(input);
    const { entries, kept } = selectRecentMessages(input.messages, MESSAGES_SECTION_CAP_TOKENS, input.priorityTargets);
    const { lines: messageLines, footer } = renderPreparedMessages(entries, kept);
    const sections = [
      ...messagesSection(messageLines, footer),
      ...activeStateSection(input.activeState),
      ...lastNoteSection(input.lastNote),
      ...notesSection(input.notes ?? [], WARM_NOTE_MAX_CHARS),
      ...todosSection(input.todos, WARM_TODOS_MAX),
    ];
    const tailSection = actionsSection(input.tail, input.totalActions, input.actionLineMaxChars);
    const left = input.budgetTokens - tokens(sections.join("\n")) - tokens(tailSection.join("\n")) - 60;
    return renderPanel(sections, objectsSection(input.objects, left), tailSection);
  },
  {
    examples: [{
      title: "one received and one sent message, one re-read file, two tail actions",
      args: [{
        messages: [
          { raw: "[target=#proj-x:abcd1234 msg=abc12345 time=2026-08-30 00:00:02Z] @alice: ping, did the deploy finish?", msgId: "abc12345", ts: "2026-08-30 00:00:02Z", self: false },
          { raw: "[target=#proj-x:abcd1234 time=2026-08-30 00:00:03Z] you sent: yes, all green", msgId: null, ts: "2026-08-30T00:00:03.000Z", self: true },
        ],
        objects: [{ name: "/workspace/MEMORY.md", touches: 2, lastTs: "2026-08-30T00:00:00.000Z", isFile: true, transcriptBody: "# Memory", rereadBody: "# Memory\n- updated", inPlay: true }],
        tail: [
          { i: 3, tool: "Bash", input: { command: "pnpm test" }, result: "exit code 1", ok: false, mutating: false, ts: "2026-08-30T00:00:00.000Z" },
          { i: 4, tool: "Read", input: { file_path: "/workspace/MEMORY.md" }, result: "# Memory", ok: true, mutating: false, ts: "2026-08-30T00:00:01.000Z" },
        ],
        totalActions: 5,
        budgetTokens: 8_000,
      }],
    }],
  },
);

/**
 * Build the constructed panel from the retired session's transcript: parse
 * the action log, resolve live re-reads, and render via the registered
 * formatter. Sections, in the order the budget protects them: recent
 * messages, objects in play (live re-read where possible), recent actions.
 */
export async function buildConstructedPanel(args: {
  transcriptPath: string;
  workspacePath?: string;
  budgetTokens?: number;
  /** Max messages in the recent-messages section; 0 disables the section. */
  recentMessagesMax?: number;
  /** Triggering wake/focus targets pinned first inside `<recent-messages>`. */
  priorityTargets?: readonly string[];
  /** Live authoritative state on this Computer (running Workers, `raft proc` jobs). */
  activeState?: PanelActiveState | null;
  /** A warm recycle (§6.5): add the last notes and open todos, and a longer action tail. */
  warm?: boolean;
  /** #proj-runtime:#80: allow short sessions (<5 tool actions) to still render messages/notes/todos, matching `buildConstructedPanelFromSummary`. */
  allowShortSession?: boolean;
}): Promise<AxSurfaceText | null> {
  const budget = args.budgetTokens ?? DEFAULT_PANEL_BUDGET_TOKENS;
  const actions = await parseTranscriptActions(args.transcriptPath);
  if (!args.allowShortSession && actions.length < 5) return null;
  const recentMessagesMax = args.recentMessagesMax ?? RECENT_MESSAGES_DEFAULT;
  const messages = recentMessagesMax > 0
    ? await collectRecentMessages(args.transcriptPath, recentMessagesMax, MESSAGE_SCAN_TAIL_BYTES, args.priorityTargets)
    : [];

  const maxIndex = Math.max(1, ...actions.map((a) => a.i));
  const lastTsMs = [...actions].reverse()
    .map((a) => (a.ts ? Date.parse(a.ts) : Number.NaN))
    .find((t) => Number.isFinite(t));
  const isInPlay = (object: HotObject): boolean => {
    if (lastTsMs !== undefined && object.lastTs) {
      const objectMs = Date.parse(object.lastTs);
      if (Number.isFinite(objectMs)) return lastTsMs - objectMs <= OBJECT_IN_PLAY_WINDOW_MS;
    }
    return object.last >= maxIndex - OBJECT_IN_PLAY_ACTIONS;
  };
  const ranked = hotObjects(actions)
    .sort((a, b) => b.touches * (0.3 + b.last / maxIndex) - a.touches * (0.3 + a.last / maxIndex))
    .sort((a, b) => Number(isInPlay(b)) - Number(isInPlay(a)));
  const objects: ResolvedPanelObject[] = [];
  for (const object of ranked) {
    const inPlay = isInPlay(object);
    let rereadBody: string | null = null;
    // Relative names resolve against the workspace (agents driving everything
    // through Bash touch files as `notes/x.md`, never absolute). MEMORY.md is
    // owned by the memory-index section — a second copy here is pure
    // duplication. Sensitive files never contribute content.
    const rereadable = inPlay && object.isFile
      && (path.isAbsolute(object.name) || args.workspacePath !== undefined)
      && !/(^|\/)MEMORY\.md$/.test(object.name)
      && !isSensitivePath(object.name);
    if (rereadable) {
      rereadBody = await rereadFile(
        path.isAbsolute(object.name) ? object.name : path.join(args.workspacePath ?? "", object.name),
      );
    }
    objects.push({
      name: object.name,
      touches: object.touches,
      lastTs: object.lastTs,
      isFile: object.isFile,
      transcriptBody: object.content,
      rereadBody,
      inPlay,
    });
  }

  if (!args.warm) {
    return formatConstructedPanel({
      messages,
      objects,
      tail: actions.slice(-RECENT_ACTIONS).map(maskedAction),
      totalActions: actions.length,
      budgetTokens: budget,
      priorityTargets: args.priorityTargets,
      activeState: args.activeState,
    });
  }
  // Warm (§6.5): the agent's own working state, kept to the in-play window
  // as files are, so an old note or list never reads as current.
  const state = await collectClaudeWorkingState(args.transcriptPath);
  const inWindow = (at: string | null): boolean => {
    if (lastTsMs === undefined || !at) return true;
    const atMs = Date.parse(at);
    return !Number.isFinite(atMs) || lastTsMs - atMs <= OBJECT_IN_PLAY_WINDOW_MS;
  };
  const notes = state.notes.filter((note) => inWindow(note.at));
  const todos = state.todos && inWindow(state.todos.at) ? state.todos : null;
  if (messages.length === 0 && actions.length === 0 && notes.length === 0 && !todos && !hasActiveState(args.activeState)) return null;
  return formatConstructedPanel({
    messages,
    objects,
    tail: actions.slice(-WARM_RECENT_ACTIONS).map(maskedAction),
    totalActions: actions.length,
    budgetTokens: budget,
    priorityTargets: args.priorityTargets,
    activeState: args.activeState,
    notes,
    todos,
    actionLineMaxChars: WARM_ACTION_LINE_MAX_CHARS,
    warm: true,
  });
}

/** Inputs that name the file an action works on; the only ones a withheld action shows. */
const PATH_INPUT_KEYS = ["file_path", "path", "notebook_path"];

/** Whether an action read or wrote a secret file: a path input, or a
 * path-shaped word of its command (`cat .env`, `cat ~/.ssh/id_rsa`). */
function touchesSensitivePath(action: TranscriptAction): boolean {
  if (PATH_INPUT_KEYS.some((key) => {
    const value = action.input[key];
    return typeof value === "string" && isSensitivePath(value);
  })) return true;
  const command = typeof action.input.command === "string" ? action.input.command : "";
  return command.split(/[\s'"`<>|;&()=]+/).some((word) => /[./]/.test(word) && isSensitivePath(word));
}

/** An action as a panel shows it: token-shaped values in its input and result
 * masked. An action on a secret file shows its tool and path only: its
 * command (a heredoc may carry the values), other inputs and result withheld. */
function maskedAction(action: TranscriptAction): TranscriptAction {
  const withheld = touchesSensitivePath(action);
  const input: Record<string, unknown> = {};
  // callForm shows a non-string value as its JSON; masked in that form.
  for (const [key, value] of Object.entries(action.input)) {
    input[key] = withheld && !PATH_INPUT_KEYS.includes(key)
      ? "[withheld]"
      : maskSecrets(typeof value === "string" ? value : JSON.stringify(value ?? ""));
  }
  return { ...action, input, result: withheld && action.result ? "[withheld]" : maskSecrets(action.result) };
}

/**
 * Build the constructed panel from the OAR host's session summary (#wg-ax
 * task #3, RFC 070 §6.2 on OAR): the same sections and the same formatter as
 * the transcript build, so a fresh session on any runtime reads one shape,
 * plus the agent's last note. The summary already holds the windows
 * (messages, actions, files, across sessions); files in play are re-read
 * live, never taken from the summary.
 */
export async function buildConstructedPanelFromSummary(args: {
  summary: SessionSummary;
  workspacePath?: string;
  budgetTokens?: number;
  /** Max messages in the recent-messages section; 0 disables the section. */
  recentMessagesMax?: number;
  /** Triggering wake/focus targets pinned first inside `<recent-messages>`. */
  priorityTargets?: readonly string[];
  /** Live authoritative state on this Computer (running Workers, `raft proc` jobs). */
  activeState?: PanelActiveState | null;
  /** A warm recycle (§6.5): add the last notes and open todos, and a longer action tail. */
  warm?: boolean;
}): Promise<AxSurfaceText | null> {
  const { summary } = args;
  const budget = args.budgetTokens ?? DEFAULT_PANEL_BUDGET_TOKENS;
  const recentMessagesMax = args.recentMessagesMax ?? RECENT_MESSAGES_DEFAULT;
  const messages = recentMessagesMax > 0
    ? orderRecentMessages(summary.messages.map((message) => ({
      raw: message.raw,
      msgId: message.msgId,
      ts: message.at,
      self: message.direction === "sent",
    })), recentMessagesMax, args.priorityTargets)
    : [];
  const actions: TranscriptAction[] = summary.actions.map((action, index) => ({
    i: index + 1,
    tool: action.tool,
    // The summary keeps a command (cut at 200 characters) or, for a file tool, its paths.
    input: action.summary ? { command: action.summary } : action.paths.length > 0 ? { path: action.paths.join(" ") } : {},
    result: action.result === "failed" ? (typeof action.exitCode === "number" ? `exit code ${action.exitCode}` : "failed") : "",
    ok: action.result !== "failed",
    mutating: action.mutating,
    ts: action.at,
  }));
  const lastActivityMs = Date.parse(summary.lastActivityAt ?? summary.updatedAt);
  const isInPlay = (lastAt: string): boolean => {
    const atMs = Date.parse(lastAt);
    return Number.isFinite(lastActivityMs) && Number.isFinite(atMs) && lastActivityMs - atMs <= OBJECT_IN_PLAY_WINDOW_MS;
  };
  // The note is carried across turns that ended without text and across
  // sessions; only one from this session and near its end is shown, by the
  // same rule as files in play, so an old "next I'll do X" never reads as current.
  const note = summary.lastNote;
  const lastNote = note && note.text.trim() && note.sessionId === summary.sessionId && isInPlay(note.at)
    ? { at: note.at, text: note.text }
    : null;
  // Warm (§6.5): this session's own notes and list, in the same window.
  const notes: PanelNote[] = args.warm
    ? (summary.notes ?? []).filter((n) => n.text.trim() && n.sessionId === summary.sessionId && isInPlay(n.at)).map((n) => ({ at: n.at, text: n.text }))
    : [];
  const todos = args.warm && summary.todos && summary.todos.sessionId === summary.sessionId && isInPlay(summary.todos.at)
    ? openTodos(summary.todos.items, summary.todos.at)
    : null;
  if (messages.length === 0 && actions.length === 0 && !lastNote && notes.length === 0 && !todos && !hasActiveState(args.activeState)) return null;
  const ranked = [...summary.files].sort((a, b) =>
    Number(isInPlay(b.lastAt)) - Number(isInPlay(a.lastAt)) || Date.parse(b.lastAt) - Date.parse(a.lastAt));
  const objects: ResolvedPanelObject[] = [];
  for (const file of ranked) {
    const inPlay = isInPlay(file.lastAt);
    // As in the transcript build: relative paths resolve against the
    // workspace, MEMORY.md is the memory block's, sensitive files never show.
    const rereadable = inPlay
      && (path.isAbsolute(file.path) || args.workspacePath !== undefined)
      && !/(^|\/)MEMORY\.md$/.test(file.path)
      && !isSensitivePath(file.path);
    const rereadBody = rereadable
      ? await rereadFile(path.isAbsolute(file.path) ? file.path : path.join(args.workspacePath ?? "", file.path))
      : null;
    objects.push({ name: file.path, touches: file.touches, lastTs: file.lastAt, isFile: true, transcriptBody: null, rereadBody, inPlay });
  }

  if (!args.warm) {
    return formatConstructedPanel({
      messages,
      objects,
      tail: actions.slice(-RECENT_ACTIONS).map(maskedAction),
      totalActions: actions.length,
      budgetTokens: budget,
      priorityTargets: args.priorityTargets,
      activeState: args.activeState,
      lastNote,
    });
  }
  // The notes include the turn's final text, so the last note would repeat
  // the newest one; it shows only when no note does.
  return formatConstructedPanel({
    messages,
    objects,
    tail: actions.slice(-WARM_RECENT_ACTIONS).map(maskedAction),
    totalActions: actions.length,
    budgetTokens: budget,
    priorityTargets: args.priorityTargets,
    activeState: args.activeState,
    lastNote: notes.length > 0 ? null : lastNote,
    notes,
    todos,
    actionLineMaxChars: WARM_ACTION_LINE_MAX_CHARS,
    warm: true,
  });
}
