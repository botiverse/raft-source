import { diagCgroupProbe } from "./nodeDiagCgroup";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Tracer } from "@botiverse/raft-shared";

// node-diag trial (#proj-o11y:#56, Tenny 9e198e82): a native addon (botiverse/node-diag, C++20)
// that CPU-profiles the event loop *during* a stall from a native thread (V8 RequestInterrupt), keeps a
// per-second process sample, and takes main's native stack when main is blocked inside native code.
// The continuous pprof profiler only gives 60 s windows at 10 ms; `server.event_loop.stall` has no profile.
//
// - The ordinary loader requires NODE_DIAG_DIR and a DEPLOYMENT_ENV of
//   "staging" (or unset outside NODE_ENV=production, i.e. local dev). The image is shared with production,
//   so production has a separate single-winner trial below.
// - Linux x64 and arm64 use separate trial prebuilds (see packages/server/vendor/node-diag).
// - Its stall events become `server.diag.*` trace events (counts, durations and function names only; no
//   request or user data). The .cpuprofile files stay in NODE_DIAG_DIR, bounded by count and size.
// - Any load or start failure logs one line and the server carries on without it.

const FORWARDED = new Set(["stall_start", "stall_end", "stall_unprofilable", "native_stack"]);
// Per event, the scalar fields kept (everything node-diag writes is process-level; this list is the contract).
const KEEP: Record<string, readonly string[]> = {
  stall_start: ["age_ms"],
  // start_wait_ms/start_call_ms split profile_start_ms; gc_* is GC pause time in the stall (node-diag ac2eefb).
  stall_end: ["stall_ms", "profile", "profile_start_ms", "start_wait_ms", "start_call_ms", "gc_ms", "gc_before_profile_ms", "in_gc_at_detect", "samples", "top_fn",
    "cgroup_window_ms", "cgroup_periods", "cgroup_throttled_periods", "cgroup_throttled_us"],
  stall_unprofilable: ["waited_ms"],
  native_stack: ["stall_n", "heartbeat_age_ms", "samples", "depth", "frames_top", "error"],
};
export const NODE_DIAG_POLL_MS = 5_000;

type NodeDiagArch = "x64" | "arm64";

export type NodeDiagDecision =
  | { load: true; dir: string; arch: NodeDiagArch }
  | { load: false; reason: "no_dir" | "production" | "environment" | "platform" };

/** Whether this process may load node-diag. Pure, for tests. */
export function nodeDiagDecision(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NodeDiagDecision {
  const dir = env.NODE_DIAG_DIR?.trim();
  if (!dir) return { load: false, reason: "no_dir" };
  const deployment = env.DEPLOYMENT_ENV?.trim().toLowerCase();
  if (deployment === "production" || deployment === "prod") return { load: false, reason: "production" };
  if (deployment ? deployment !== "staging" : env.NODE_ENV === "production") {
    // Unknown deployments (release-qa, anything new) and a production NODE_ENV without DEPLOYMENT_ENV stay off.
    return { load: false, reason: deployment ? "environment" : "production" };
  }
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return { load: false, reason: "platform" };
  return { load: true, dir, arch };
}

/** One node-diag events.jsonl line -> trace event attrs, or null when it is not forwarded. Pure, for tests. */
export function toDiagEvent(line: string): { name: string; attrs: Record<string, string | number | boolean> } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const type = rec.type;
  if (typeof type !== "string" || !FORWARDED.has(type)) return null;
  const attrs: Record<string, string | number | boolean> = {};
  for (const key of KEEP[type] ?? []) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) attrs[key] = v;
    else if (typeof v === "boolean") attrs[key] = v;
    else if (typeof v === "string") attrs[key] = v.slice(0, 200);
  }
  return { name: `server.diag.${type}`, attrs };
}

interface NodeDiagModule {
  start(opts: Record<string, unknown>): void;
  stop(): void;
}

export interface NodeDiagHandle {
  stop(): void;
}

/**
 * Start node-diag if allowed (see nodeDiagDecision), forwarding its stall events to `tracer`.
 * The options are for tests; by default it requires the vendored build for this process's arch.
 */
export function startNodeDiagFromEnv(
  tracer: Tracer,
  env: NodeJS.ProcessEnv = process.env,
  {
    load = loadVendored,
    pollMs = NODE_DIAG_POLL_MS,
    platform = process.platform,
    arch = process.arch,
  }: {
    load?: (arch: NodeDiagArch) => NodeDiagModule;
    pollMs?: number;
    platform?: NodeJS.Platform;
    arch?: string;
  } = {},
): NodeDiagHandle | null {
  const decision = nodeDiagDecision(env, platform, arch);
  if (!decision.load) {
    if (decision.reason !== "no_dir") console.warn(`[Slock] node-diag not loaded: ${decision.reason}`);
    return null;
  }
  return startDiag(tracer, decision, load, pollMs);
}

// A single, non-renewable claim across the entire production rollout. No retry
// on an uncertain reply, no promotion of a second task on exit or load failure.
export async function startProductionDiagTrial(
  tracer: Tracer,
  env: NodeJS.ProcessEnv,
  claim: () => Promise<boolean>,
  load = loadVendored,
  platform = process.platform,
  arch = process.arch,
): Promise<void> {
  if (env.DEPLOYMENT_ENV !== "production" || env.NODE_DIAG_TRIAL !== "single-56-v1"
    || platform !== "linux" || arch !== "arm64") return;
  try {
    if (!await claim()) return;
    const handle = startDiag(tracer, { load: true, dir: "/tmp/node-diag", arch }, load, NODE_DIAG_POLL_MS);
    if (!handle) return;
    setTimeout(() => {
      handle.stop();
      tracer.emitEvent("server.diag.trial_complete", { surface: "server", attrs: { arch } });
    }, 30 * 60_000).unref();
  } catch {
    console.warn("[Slock] node-diag trial skipped");
  }
}

function startDiag(
  tracer: Tracer,
  decision: Extract<NodeDiagDecision, { load: true }>,
  load: (arch: NodeDiagArch) => NodeDiagModule,
  pollMs: number,
): NodeDiagHandle | null {
  let diag: NodeDiagModule;
  try {
    diag = load(decision.arch);
    diag.start({ dir: decision.dir });
  } catch (err) {
    console.warn("[Slock] node-diag failed to start:", err instanceof Error ? err.message : String(err));
    return null;
  }
  tracer.emitEvent("server.diag.started", { surface: "server", attrs: { arch: decision.arch, ...diagCgroupProbe() } });
  const file = path.join(decision.dir, "events.jsonl");
  let offset = 0;
  let partial = "";
  const poll = () => {
    try {
      const size = fs.statSync(file).size;
      if (size < offset) offset = 0; // rotated to events.jsonl.1; the tail of the old file is dropped
      if (size === offset) return;
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(size - offset, 1 << 20));
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        const text = partial + buf.subarray(0, n).toString("utf8");
        const lines = text.split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          const ev = line ? toDiagEvent(line) : null;
          if (ev) tracer.emitEvent(ev.name, { surface: "server", attrs: ev.attrs });
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // No file yet, or a read raced a rotation: try again next tick. Never affects the process.
    }
  };
  const timer = setInterval(poll, pollMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
      poll();
      try {
        diag.stop();
      } catch {
        // already stopped
      }
    },
  };
}

function loadVendored(arch: NodeDiagArch): NodeDiagModule {
  // Same relative path from src/tracing and dist/tracing.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = path.join(here, "..", "..", "vendor", "node-diag", `linux-${arch}`, "index.js");
  return createRequire(import.meta.url)(entry) as NodeDiagModule;
}
