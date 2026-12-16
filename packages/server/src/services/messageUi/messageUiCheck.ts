// Runs Sprout's check of one generated view in a process of its own
// (#proj-chat:#74, docs/contracts/message-gen-ui.md). The view is code an
// agent wrote; checking it means compiling and running it. The API process
// never does that: it starts `messageUiCheckWorker.mjs` per view, writes the
// source to its stdin and reads one JSON answer from its stdout.
//
// What bounds the process:
// - environment: PATH and NODE_ENV only, so none of the server's secrets;
// - Node's permission model (`--permission`): it reads files under the
//   workspace root (its own code and node_modules) and nothing else, writes
//   none, and starts no process, worker or native addon;
// - `--max-old-space-size` for its own heap (Sprout caps the sandbox's memory
//   and steps inside QuickJS itself: 32 MiB, a fixed number of CPU ticks);
// - a wall-clock deadline, after which it is SIGKILLed;
// - the answer is cut at a byte cap and read as hostile text;
// - a server that runs as root (production) starts it as `nobody` without
//   capabilities through `setpriv`, as the image decoders run
//   (attachmentImageDecode/nativeThumbnail.ts). When setpriv cannot do that,
//   nothing runs and the check is unavailable.
// - at most MAX_RUNNING at once on a replica, MAX_WAITING more waiting; past
//   that the check is unavailable (the send is refused, 503), never queued
//   without bound.
//
// It is not a container: the process has the network namespace of the server
// and reads world-readable files under the workspace. The sandbox that holds
// the view's code is Sprout's QuickJS; this process is the second wall, so a
// sandbox escape or a runaway compile lands in a process with no secrets and
// no write access instead of the API process.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MESSAGE_UI_COMPONENT_POLICY,
  MESSAGE_UI_FIX_NEXT_STEP,
  MESSAGE_UI_HOST_ID,
  MESSAGE_UI_LIMITS,
  type MessageUiSnapshot,
} from "@botiverse/raft-shared";

/** What the check's process said about a view, after the server read it. */
export interface MessageUiCheckAnswer {
  /** Sprout rendered the view and found nothing that needs fixing. */
  ok: boolean;
  rendered: boolean;
  /** Sprout's diagnostics for the author: what is wrong, the line, the fix. Free text. */
  diagnosticText: string;
  /** Sprout's diagnostic codes, for the trace. */
  codes: string[];
  /** Names of shared state the source declares (`export const shared`). Phase 1 takes none. */
  sharedKeys: string[];
  /** Wake rules the source declares (`export const wake`). Phase 1 takes none. */
  wakeRules: number;
  /** Module specifiers the source imports. Phase 1 takes none. */
  imports: string[];
  /** The first render as a static snapshot; null unless `ok`. */
  snapshot: MessageUiSnapshot | null;
  nodes: number;
}

export type MessageUiCheckOutcome =
  | { kind: "answer"; answer: MessageUiCheckAnswer }
  /** The view ran past the deadline or the heap: its own cost. */
  | { kind: "exceeded"; reason: "timeout" | "memory" | "output" }
  /** The check could not run or answer for a reason that is not the view's. */
  | { kind: "unavailable"; reason: "busy" | "spawn_failed" | "crashed" | "bad_answer" };

export type MessageUiChecker = (source: string) => Promise<MessageUiCheckOutcome>;

const WORKER_FILE = fileURLToPath(new URL("./messageUiCheckWorker.mjs", import.meta.url));
/** The workspace root: packages/server/src/services/messageUi, five levels up. */
const WORKSPACE_ROOT = path.resolve(path.dirname(WORKER_FILE), "../../../../..");
const CHILD_PATH = "/usr/local/bin:/usr/bin:/bin";
const HEAP_MB = 192;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_RUNNING = 2;
const MAX_WAITING = 8;
const NOBODY_UID = 65534;
const NOBODY_GID = 65534;
const AS_NOBODY = [`--reuid=${NOBODY_UID}`, `--regid=${NOBODY_GID}`, "--clear-groups", "--no-new-privs", "--bounding-set=-all", "--inh-caps=-all", "--"];

let running = 0;
const waiting: Array<() => void> = [];

async function withSlot<T>(work: () => Promise<T>): Promise<T | "busy"> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) return "busy";
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function strings(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string").slice(0, max).map((entry) => entry.slice(0, 200)) : [];
}

/** The answer, read as hostile text: a shape other than the worker's is no answer. */
function readAnswer(text: string): MessageUiCheckAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.ok !== "boolean" || typeof raw.rendered !== "boolean" || typeof raw.diagnosticText !== "string") return null;
  const snapshot = raw.snapshot as Partial<MessageUiSnapshot> | null | undefined;
  const snapshotOk = !!snapshot && typeof snapshot === "object" && typeof snapshot.protocolVersion === "number"
    && typeof snapshot.stateSeq === "number" && !!snapshot.root && typeof snapshot.root === "object" && typeof snapshot.root.tag === "string";
  if (raw.ok && !snapshotOk) return null;
  const metrics = raw.metrics as { nodes?: unknown } | undefined;
  return {
    ok: raw.ok,
    rendered: raw.rendered,
    diagnosticText: raw.diagnosticText.slice(0, 8000),
    codes: strings(raw.codes, 64),
    sharedKeys: strings(raw.sharedKeys, 64),
    wakeRules: typeof raw.wakeRules === "number" && Number.isFinite(raw.wakeRules) ? raw.wakeRules : 0,
    imports: strings(raw.imports, 64),
    snapshot: raw.ok && snapshotOk ? (snapshot as MessageUiSnapshot) : null,
    nodes: typeof metrics?.nodes === "number" && Number.isFinite(metrics.nodes) ? metrics.nodes : 0,
  };
}

function runWorker(source: string, timeoutMs: number): Promise<MessageUiCheckOutcome> {
  return new Promise((resolve) => {
    const nodeArgs = [
      "--permission",
      `--allow-fs-read=${path.join(WORKSPACE_ROOT, "*")}`,
      `--max-old-space-size=${HEAP_MB}`,
      WORKER_FILE,
    ];
    const asRoot = process.getuid?.() === 0;
    const [command, args] = asRoot ? ["setpriv", [...AS_NOBODY, process.execPath, ...nodeArgs]] as const : [process.execPath, nodeArgs] as const;
    let child;
    try {
      child = spawn(command, args, {
        cwd: WORKSPACE_ROOT,
        env: { PATH: asRoot ? CHILD_PATH : `${path.dirname(process.execPath)}:${CHILD_PATH}`, NODE_ENV: "production" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve({ kind: "unavailable", reason: "spawn_failed" });
      return;
    }
    let settled = false;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    const finish = (outcome: MessageUiCheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: "exceeded", reason: "timeout" }), timeoutMs);
    child.on("error", () => finish({ kind: "unavailable", reason: "spawn_failed" }));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) finish({ kind: "exceeded", reason: "output" });
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => { /* the process ended before it read its input; `close` says how */ });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        const answer = readAnswer(Buffer.concat(chunks).toString("utf8"));
        finish(answer ? { kind: "answer", answer } : { kind: "unavailable", reason: "bad_answer" });
        return;
      }
      // V8 aborts (SIGABRT, or exit 134) when the heap limit is reached.
      const outOfMemory = signal === "SIGABRT" || code === 134 || /heap out of memory|Allocation failed/i.test(stderr);
      finish(outOfMemory ? { kind: "exceeded", reason: "memory" } : { kind: "unavailable", reason: "crashed" });
    });
    child.stdin.end(JSON.stringify({
      source,
      hostId: MESSAGE_UI_HOST_ID,
      components: MESSAGE_UI_COMPONENT_POLICY,
      // Sprout writes it after its own "Next: ".
      resubmitHint: `${MESSAGE_UI_FIX_NEXT_STEP}.`,
    }));
  });
}

/** Checks one view's source in a process of its own. Never throws. */
export const checkMessageUiInWorker: MessageUiChecker = async (source) => {
  const outcome = await withSlot(() => runWorker(source, MESSAGE_UI_LIMITS.checkTimeoutMs));
  return outcome === "busy" ? { kind: "unavailable", reason: "busy" } : outcome;
};

/** Tests only: the worker with another deadline. */
export function __runMessageUiCheckForTests(source: string, timeoutMs: number): Promise<MessageUiCheckOutcome> {
  if (process.env.NODE_ENV !== "test") throw new Error("Message UI check hooks are test-only");
  return runWorker(source, timeoutMs);
}
