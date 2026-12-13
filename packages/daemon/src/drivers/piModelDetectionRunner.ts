import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtimeModelSourceOutcomeFromSet, type RuntimeModelSourceOutcome } from "@botiverse/raft-shared";
import { resolveSelfExec, type SelfExecHost } from "@botiverse/raft-shared/src/selfExec";
import { ambientProcessEnv } from "../processEnvPatch";
import {
  PI_MODEL_DETECTION_CHILD_MODE,
  parsePiModelDetectionChildStdout,
} from "../piModelDetectionChild";
import { currentSelfExecHost, killRuntimeDetectionTree } from "../runtimeDetectionRound";
import type { RuntimeModelDetectionContext } from "./types";

/**
 * #proj-runtime:#141 (cs36): isolate Pi model detection in a short-lived child
 * process (`<self> __detect-pi-models`) so a broken extension calling
 * `process.exit(1)`, throwing, or hanging never kills the Computer runner
 * process.
 */
export const PI_MODEL_DETECTION_TIMEOUT_MS = 15_000;

/** Cap stdout read from the detection child so noisy extensions cannot OOM the parent. */
const MAX_CHILD_STDOUT_BYTES = 4 * 1024 * 1024;

/**
 * Strip inspector / heap flags from the parent's `execArgv` so the detection
 * child does not collide on an inspector port or inherit an oversized heap cap.
 */
export function piModelDetectionHost(host: SelfExecHost): SelfExecHost {
  return {
    ...host,
    execArgv: host.execArgv.filter((arg) => !/^--(?:max-old-space-size|max_old_space_size|inspect)/.test(arg)),
  };
}

export interface PiModelDetectionRunnerDeps {
  spawnFn?: typeof nodeSpawn;
  host?: SelfExecHost;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  platform?: NodeJS.Platform;
  killTree?: (pid: number, platform: NodeJS.Platform) => void;
}

export function detectPiModelsInChild(
  traceContext: RuntimeModelDetectionContext = {},
  deps: PiModelDetectionRunnerDeps = {},
): Promise<RuntimeModelSourceOutcome> {
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  const platform = deps.platform ?? process.platform;
  const killTree = deps.killTree ?? killRuntimeDetectionTree;
  const timeoutMs = deps.timeoutMs ?? PI_MODEL_DETECTION_TIMEOUT_MS;
  const maxStdoutBytes = deps.maxStdoutBytes ?? MAX_CHILD_STDOUT_BYTES;
  const host = piModelDetectionHost(deps.host ?? currentSelfExecHost());
  const { command, args } = resolveSelfExec([PI_MODEL_DETECTION_CHILD_MODE], host);

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let child: ChildProcess | null = null;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let isolatedCwd: string | null = null;

    const cleanupIsolatedCwd = () => {
      if (!isolatedCwd) return;
      const dir = isolatedCwd;
      try {
        rmSync(dir, { recursive: true, force: true });
        isolatedCwd = null;
      } catch {
        // Retry once child closes if a handle was still open (e.g. Windows).
      }
    };

    const terminateChild = () => {
      if (child?.pid) {
        killTree(child.pid, platform);
      } else {
        try {
          child?.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    };

    const settle = (outcome: RuntimeModelSourceOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(outcome);
    };

    try {
      isolatedCwd = mkdtempSync(path.join(os.tmpdir(), "raft-pi-detect-cwd-"));
      child = spawnFn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...(deps.env ?? ambientProcessEnv()),
          RAFT_PI_MODEL_DETECT_ISOLATED_CWD: isolatedCwd,
        },
        detached: platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      cleanupIsolatedCwd();
      const errorClass = error instanceof Error ? error.name : "Error";
      console.warn("[pi-driver] detect_models child spawn threw (%s)", errorClass);
      traceContext.span?.addEvent("daemon.pi.models.result", {
        outcome: "child_failed",
        isolated_child: true,
        error_class: errorClass,
      });
      settle({ kind: "error", retryable: true, code: "detect_failed" });
      return;
    }

    timer = setTimeout(() => {
      terminateChild();
      cleanupIsolatedCwd();
      console.warn("[pi-driver] detect_models child timed out after %dms", timeoutMs);
      traceContext.span?.addEvent("daemon.pi.models.result", {
        outcome: "child_timeout",
        isolated_child: true,
        timeout_ms: timeoutMs,
      });
      settle({ kind: "error", retryable: true, code: "detect_timeout" });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxStdoutBytes) {
        stdoutChunks.length = 0;
        terminateChild();
        cleanupIsolatedCwd();
        console.warn("[pi-driver] detect_models child stdout exceeded %d bytes", maxStdoutBytes);
        traceContext.span?.addEvent("daemon.pi.models.result", {
          outcome: "child_failed",
          isolated_child: true,
          error_class: "stdout_overflow",
        });
        settle({ kind: "error", retryable: true, code: "detect_failed" });
        return;
      }
      stdoutChunks.push(buf);
    });

    child.on("error", (error) => {
      cleanupIsolatedCwd();
      const errorClass = error instanceof Error ? error.name : "Error";
      console.warn("[pi-driver] detect_models child error (%s)", errorClass);
      traceContext.span?.addEvent("daemon.pi.models.result", {
        outcome: "child_failed",
        isolated_child: true,
        error_class: errorClass,
      });
      settle({ kind: "error", retryable: true, code: "detect_failed" });
    });

    child.on("close", (code, signal) => {
      cleanupIsolatedCwd();
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const parsed = parsePiModelDetectionChildStdout(stdout);

      if (code === 0 && parsed?.ok === true) {
        traceContext.span?.addEvent("daemon.pi.models.services_ready", {
          available_models_count: parsed.availableModelsCount,
          ...parsed.diagnosticAttrs,
          isolated_child: true,
        });
        if (parsed.extensionLoadErrorCount > 0) {
          traceContext.span?.addEvent("daemon.pi.models.extension_load_failed", {
            extension_load_error_count: parsed.extensionLoadErrorCount,
            extension_loaded_count: parsed.extensionLoadedCount,
            isolated_child: true,
          });
        }
        traceContext.span?.addEvent("daemon.pi.models.result", {
          available_models_count: parsed.availableModelsCount,
          returned_models_count: parsed.result?.models?.length ?? 0,
          outcome: parsed.result ? "models_returned" : "no_models",
          ...parsed.diagnosticAttrs,
          isolated_child: true,
        });
        console.info(
          "[pi-driver] detect_models agentDir=%s available=%d returned=%d",
          parsed.agentDir,
          parsed.availableModelsCount,
          parsed.result?.models?.length ?? 0,
        );
        settle(runtimeModelSourceOutcomeFromSet(parsed.result));
        return;
      }

      const errorClass = parsed?.ok === false ? parsed.errorClass : undefined;
      console.warn(
        "[pi-driver] detect_models child exited abnormally (code=%s signal=%s%s)",
        code ?? "null",
        signal ?? "null",
        errorClass ? ` errorClass=${errorClass}` : "",
      );
      traceContext.span?.addEvent("daemon.pi.models.result", {
        outcome: "child_failed",
        isolated_child: true,
        ...(code !== null ? { exit_code: code } : {}),
        ...(signal !== null ? { signal } : {}),
        ...(errorClass ? { error_class: errorClass } : {}),
      });
      settle({ kind: "error", retryable: true, code: "detect_failed" });
    });
  });
}
