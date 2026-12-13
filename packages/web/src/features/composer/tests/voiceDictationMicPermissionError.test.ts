import assert from "node:assert/strict";
import { DictationMicError } from "@holtjs/live/dictation";
import { classifyDictationSdkError, refineMicPermissionError } from "../voiceDictationSdkBridge";
import { createDictationSessionHandle } from "../voiceDictationSessionHandle";
import { buildVoiceDictationSessionSummary } from "../voiceDictationSessionMetrics";

function permissionsReading(state: PermissionState | Error): Pick<Permissions, "query"> {
  return {
    query: async () => {
      if (state instanceof Error) throw state;
      return { state } as PermissionStatus;
    },
  };
}

function refusal(message = "Permission denied"): DictationMicError {
  return new DictationMicError("mic_permission", undefined, {
    cause: new DOMException(message, "NotAllowedError"),
    step: "getUserMedia",
    rawErrorName: "NotAllowedError",
  });
}

async function codeOf(error: unknown, permissions: Pick<Permissions, "query"> | undefined): Promise<unknown> {
  const refined = await refineMicPermissionError(error, permissions);
  return refined instanceof DictationMicError ? refined.code : refined;
}

test("a refusal while the microphone permission reads granted is not a settings problem: failed (#proj-workspace:#492)", async () => {
  const error = refusal();
  const refined = await refineMicPermissionError(error, permissionsReading("granted"));
  assert.ok(refined instanceof DictationMicError);
  assert.equal(refined.code, "failed");
  assert.equal(refined.cause, error.cause);
  assert.equal(refined.step, "getUserMedia");
  assert.equal(refined.rawErrorName, "NotAllowedError");
});

test("a refusal the settings explain keeps mic_permission", async () => {
  // The site or Raft Desktop (macOS TCC denied) refuses: the check reads denied.
  assert.equal(await codeOf(refusal(), permissionsReading("denied")), "mic_permission");
  // The prompt was dismissed.
  assert.equal(await codeOf(refusal(), permissionsReading("prompt")), "mic_permission");
  // Chromium's refusal by the operating system reads granted for the site.
  assert.equal(await codeOf(refusal("Permission denied by system"), permissionsReading("granted")), "mic_permission");
});

test("where the permission can't be read, the SDK's code stays", async () => {
  assert.equal(await codeOf(refusal(), undefined), "mic_permission");
  assert.equal(await codeOf(refusal(), permissionsReading(new TypeError("microphone is not a valid permission name"))), "mic_permission");
  const throwsAtOnce: Pick<Permissions, "query"> = { query: () => { throw new TypeError("unsupported"); } };
  assert.equal(await codeOf(refusal(), throwsAtOnce), "mic_permission");
  // A query that never settles does not hold the error: the start fails with the SDK's code after the timeout.
  const never: Pick<Permissions, "query"> = { query: () => new Promise<PermissionStatus>(() => {}) };
  assert.equal(await codeOf(refusal(), never), "mic_permission");
});

test("other mic errors pass through untouched", async () => {
  const busy = new DictationMicError("mic_busy");
  assert.equal(await refineMicPermissionError(busy, permissionsReading("granted")), busy);
  const none = new DictationMicError("mic_none");
  assert.equal(await refineMicPermissionError(none, permissionsReading("granted")), none);
  const plain = new Error("boom");
  assert.equal(await refineMicPermissionError(plain, permissionsReading("granted")), plain);
});

test("classifyDictationSdkError records micFailureStep and rawErrorName into session metrics (#wg-live:#72)", () => {
  const session = createDictationSessionHandle({
    id: 1,
    sessionSeq: 1,
    serverId: "srv-1",
    baseComposerText: "",
    mode: "tap",
    startedAt: 1000,
    releaseReloadHold: () => {},
  });

  const resolution = classifyDictationSdkError({
    session,
    scope: "active",
    error: { code: "failed" },
    context: {
      connectMode: "serial",
      micFailureStep: "worklet_load",
      rawErrorName: "AbortError",
    },
  });
  assert.deepEqual(resolution, { kind: "fail_active", error: { code: "failed" } });

  const summary = buildVoiceDictationSessionSummary(session.metrics, "error", null, "failed", 1150);
  assert.ok(summary);
  assert.equal(summary.errorCode, "failed");
  assert.equal(summary.micFailureStep, "worklet_load");
  assert.equal(summary.rawErrorName, "AbortError");
});
