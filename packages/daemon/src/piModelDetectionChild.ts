import type { PiModelDetectionDiagnostics } from "./drivers/index";

/**
 * #proj-runtime:#141 (cs36): `<self> __detect-pi-models` runs Pi model
 * detection in a short-lived child process of this binary so a broken or
 * crashing Pi extension/package (e.g. calling `process.exit(1)`) can never
 * kill the Computer runner daemon.
 *
 * Wire format on stdout: a single line prefixed with
 * `PI_MODEL_DETECTION_RESULT_PREFIX` carrying a JSON `PiModelDetectionChildPayload`.
 * Using an explicit line prefix makes parsing resilient to extensions that
 * write noise to stdout while loading.
 */
export const PI_MODEL_DETECTION_CHILD_MODE = "__detect-pi-models";
export const PI_MODEL_DETECTION_RESULT_PREFIX = "__RAFT_PI_MODELS_RESULT__:";

export type PiModelDetectionChildPayload =
  | ({ ok: true } & PiModelDetectionDiagnostics)
  | { ok: false; errorClass: string };

export function encodePiModelDetectionChildPayload(payload: PiModelDetectionChildPayload): string {
  return `\n${PI_MODEL_DETECTION_RESULT_PREFIX}${JSON.stringify(payload)}\n`;
}

export function parsePiModelDetectionChildStdout(stdout: string): PiModelDetectionChildPayload | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith(PI_MODEL_DETECTION_RESULT_PREFIX)) continue;
    const rawJson = line.slice(PI_MODEL_DETECTION_RESULT_PREFIX.length);
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return null;
      if (parsed.ok === false && typeof parsed.errorClass === "string") {
        return { ok: false, errorClass: parsed.errorClass };
      }
      if (
        parsed.ok === true
        && typeof parsed.agentDir === "string"
        && typeof parsed.availableModelsCount === "number"
        && typeof parsed.extensionLoadErrorCount === "number"
        && typeof parsed.extensionLoadedCount === "number"
        && typeof parsed.diagnosticAttrs === "object"
        && parsed.diagnosticAttrs !== null
        && !Array.isArray(parsed.diagnosticAttrs)
        && (parsed.result === null || (typeof parsed.result === "object" && Array.isArray((parsed.result as { models?: unknown }).models)))
      ) {
        return parsed as unknown as PiModelDetectionChildPayload;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

export interface PiModelDetectionChildDeps {
  detect?: () => Promise<PiModelDetectionDiagnostics>;
  write?: (chunk: string) => Promise<void>;
  exit?: (code: number) => void;
}

/**
 * Child-mode main: run isolated Pi model detection and write one framed JSON
 * result line to stdout. Loaded lazily via `./drivers/index` only when the
 * child mode runs.
 */
export async function runPiModelDetectionChildMain(deps: PiModelDetectionChildDeps = {}): Promise<number> {
  const write = deps.write ?? ((chunk: string) => new Promise<void>((resolve, reject) => {
    process.stdout.write(chunk, (error) => (error ? reject(error) : resolve()));
  }));

  let payload: PiModelDetectionChildPayload;
  let exitCode = 0;
  try {
    const detect = deps.detect ?? (async () => {
      const { detectPiModelsWithDiagnostics } = await import("./drivers/index");
      return detectPiModelsWithDiagnostics();
    });
    const diagnostics = await detect();
    payload = { ok: true, ...diagnostics };
  } catch (error) {
    exitCode = 1;
    payload = {
      ok: false,
      errorClass: error instanceof Error ? error.name : "Error",
    };
  }

  try {
    await write(encodePiModelDetectionChildPayload(payload));
  } catch {
    exitCode = 1;
  }

  // Extensions may leave timers or handles open; exit explicitly once flushed.
  if (deps.exit) {
    deps.exit(exitCode);
    return exitCode;
  }
  process.exit(exitCode);
}
