import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DictationMicError } from "@holtjs/live/dictation";
import { VoiceDictationController } from "../voiceDictationController";
import {
  VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY,
  enumerateVoiceDictationMicrophones,
  normalizeAudioInputDevices,
  readPreferredVoiceDictationMic,
  requestVoiceDictationMicrophoneAccess,
  resolvePreferredMicForDictationStart,
  resolvePreferredVoiceDictationMic,
  writePreferredVoiceDictationMic,
} from "../voiceDictationMicPreferences";
import type {
  AudioInputDeviceLike,
  MediaDevicesLike,
  StoredVoiceDictationMicPreference,
} from "../voiceDictationMicPreferences";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationMicCapture,
  VoiceDictationTransport,
  VoiceDictationTransportCallbacks,
} from "../voiceDictationTransport";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.get(key) ?? null; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(key, value); },
  };
}

function createFakeTransport() {
  let latestCallbacks: VoiceDictationTransportCallbacks | null = null;
  const transport: VoiceDictationTransport = {
    connect: async (_params, callbacks) => {
      latestCallbacks = callbacks;
      return {
        sendAudio: () => {},
        finish: async () => { callbacks.onFinished(); },
        abort: () => {},
      };
    },
  };
  return {
    transport,
    emitReady: () => latestCallbacks?.onReady(),
    emitFinal: (text: string) => latestCallbacks?.onFinal(text),
  };
}

function createComposerStub() {
  let value = "";
  let selection = { start: 0, end: 0 };
  return {
    getValue: () => value,
    composer: {
      getInput: () => null,
      getValue: () => value,
      getSelection: () => selection,
      syncComposerValue: (nextValue: string, caret: number) => {
        value = nextValue;
        selection = { start: caret, end: caret };
      },
    },
  };
}

test("localStorage persistence reads, writes, clears, and rejects invalid/pseudo values", () => {
  const storage = createMemoryStorage();
  assert.equal(readPreferredVoiceDictationMic(storage), null);

  const pref: StoredVoiceDictationMicPreference = {
    deviceId: "usb-mic-1",
    groupId: "group-usb",
    label: "Blue Yeti Nano",
  };
  writePreferredVoiceDictationMic(pref, storage);
  assert.deepEqual(readPreferredVoiceDictationMic(storage), pref);

  // Pseudo ids ("default" / "communications") are rejected and treated as system default.
  storage.setItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY, JSON.stringify({ deviceId: "default", label: "Default" }));
  assert.equal(readPreferredVoiceDictationMic(storage), null);

  // Corrupted JSON fails safely to null.
  storage.setItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY, "{not-valid-json");
  assert.equal(readPreferredVoiceDictationMic(storage), null);

  writePreferredVoiceDictationMic(pref, storage);
  writePreferredVoiceDictationMic(null, storage);
  assert.equal(storage.getItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY), null);
});

test("normalizeAudioInputDevices filters non-inputs, strips pseudo devices, and dedupes deviceIds", () => {
  const raw: AudioInputDeviceLike[] = [
    { kind: "audiooutput", deviceId: "spk-1", groupId: "g0", label: "Built-in Output" },
    { kind: "audioinput", deviceId: "default", groupId: "g1", label: "Default - MacBook Pro Microphone" },
    { kind: "audioinput", deviceId: "communications", groupId: "g1", label: "Communications - MacBook Pro Microphone" },
    { kind: "audioinput", deviceId: "mic-1", groupId: "g1", label: "MacBook Pro Microphone" },
    { kind: "audioinput", deviceId: "mic-1", groupId: "g1", label: "Duplicate Entry" },
    { kind: "audioinput", deviceId: "mic-2", groupId: "g2", label: "  AirPods Pro  " },
  ];
  const result = normalizeAudioInputDevices(raw);
  assert.equal(result.hasLabelledDevices, true);
  assert.deepEqual(result.devices, [
    { deviceId: "mic-1", groupId: "g1", label: "MacBook Pro Microphone" },
    { deviceId: "mic-2", groupId: "g2", label: "AirPods Pro" },
  ]);

  const ungranted = normalizeAudioInputDevices([
    { kind: "audioinput", deviceId: "", groupId: "", label: "" },
  ]);
  assert.equal(ungranted.hasLabelledDevices, false);
  assert.deepEqual(ungranted.devices, []);
});

test("resolvePreferredVoiceDictationMic recovers rotated deviceId via groupId+label and unique label, and keeps missing pref intact", () => {
  const saved: StoredVoiceDictationMicPreference = {
    deviceId: "old-id",
    groupId: "group-yeti",
    label: "Blue Yeti Nano",
  };

  // 1. Exact deviceId match
  const exact = resolvePreferredVoiceDictationMic(saved, [
    { deviceId: "old-id", groupId: "group-yeti", label: "Blue Yeti Nano" },
  ]);
  assert.equal(exact.status, "matched");
  assert.equal(exact.deviceId, "old-id");
  assert.equal(exact.migrated, false);

  // 2. Rotated deviceId recovered by unique groupId + label
  let migratedPref: StoredVoiceDictationMicPreference | null = null;
  const byGroupAndLabel = resolvePreferredVoiceDictationMic(
    saved,
    [
      { deviceId: "mic-builtin", groupId: "group-builtin", label: "Built-in Mic" },
      { deviceId: "rotated-id-2", groupId: "group-yeti", label: "Blue Yeti Nano" },
      { deviceId: "other-yeti", groupId: "group-other", label: "Blue Yeti Nano" },
    ],
    (next) => { migratedPref = next; },
  );
  assert.equal(byGroupAndLabel.status, "matched");
  assert.equal(byGroupAndLabel.deviceId, "rotated-id-2");
  assert.equal(byGroupAndLabel.migrated, true);
  assert.deepEqual(migratedPref, { deviceId: "rotated-id-2", groupId: "group-yeti", label: "Blue Yeti Nano" });

  // 3. Both deviceId & groupId changed after restart/replug -> unique label recovery
  migratedPref = null;
  const byUniqueLabel = resolvePreferredVoiceDictationMic(
    saved,
    [
      { deviceId: "mic-builtin", groupId: "group-builtin", label: "Built-in Mic" },
      { deviceId: "rotated-id-3", groupId: "group-new", label: "Blue Yeti Nano" },
    ],
    (next) => { migratedPref = next; },
  );
  assert.equal(byUniqueLabel.status, "matched");
  assert.equal(byUniqueLabel.deviceId, "rotated-id-3");
  assert.equal(byUniqueLabel.migrated, true);
  assert.deepEqual(migratedPref, { deviceId: "rotated-id-3", groupId: "group-new", label: "Blue Yeti Nano" });

  // 4. Ambiguous duplicate label with different groupIds -> unavailable (does not guess)
  const ambiguous = resolvePreferredVoiceDictationMic(saved, [
    { deviceId: "yeti-a", groupId: "group-a", label: "Blue Yeti Nano" },
    { deviceId: "yeti-b", groupId: "group-b", label: "Blue Yeti Nano" },
  ]);
  assert.equal(ambiguous.status, "unavailable");
  assert.equal(ambiguous.deviceId, null);

  // 5. Completely unplugged -> unavailable with missingPreference preserved
  const missing = resolvePreferredVoiceDictationMic(saved, [
    { deviceId: "mic-builtin", groupId: "group-builtin", label: "Built-in Mic" },
  ]);
  assert.equal(missing.status, "unavailable");
  assert.deepEqual(missing.missingPreference, saved);
});

test("enumerateVoiceDictationMicrophones never calls getUserMedia; manual probe stops every track immediately", async () => {
  let getUserMediaCalls = 0;
  let stoppedTracks = 0;
  let granted = false;

  const mediaDevices: MediaDevicesLike = {
    enumerateDevices: async () => granted
      ? [
          { kind: "audioinput", deviceId: "default", groupId: "g1", label: "Default - Built-in Mic" },
          { kind: "audioinput", deviceId: "mic-1", groupId: "g1", label: "Built-in Mic" },
        ]
      : [{ kind: "audioinput", deviceId: "", groupId: "", label: "" }],
    getUserMedia: async () => {
      getUserMediaCalls += 1;
      granted = true;
      return {
        getTracks: () => [
          { stop: () => { stoppedTracks += 1; } } as MediaStreamTrack,
          { stop: () => { stoppedTracks += 1; } } as MediaStreamTrack,
        ],
      } as unknown as MediaStream;
    },
  };

  const before = await enumerateVoiceDictationMicrophones(mediaDevices);
  assert.equal(getUserMediaCalls, 0);
  assert.equal(before.hasPermission, false);
  assert.deepEqual(before.devices, []);

  const probed = await requestVoiceDictationMicrophoneAccess(mediaDevices);
  assert.equal(getUserMediaCalls, 1);
  assert.equal(stoppedTracks, 2);
  assert.equal(probed.ok, true);
  if (probed.ok) {
    assert.equal(probed.hasPermission, true);
    assert.deepEqual(probed.devices, [{ deviceId: "mic-1", groupId: "g1", label: "Built-in Mic" }]);
  }
});

test("resolvePreferredMicForDictationStart migrates rotated deviceId in storage and keeps missing pref intact", async () => {
  const storage = createMemoryStorage();
  writePreferredVoiceDictationMic({ deviceId: "old-id", groupId: "g-usb", label: "Shure MV7" }, storage);

  const rotatedDevices: MediaDevicesLike = {
    enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "new-id", groupId: "g-usb", label: "Shure MV7" },
    ],
  };
  const resolved = await resolvePreferredMicForDictationStart({ storage, mediaDevices: rotatedDevices });
  assert.deepEqual(resolved, { kind: "preferred", deviceId: "new-id" });
  assert.deepEqual(readPreferredVoiceDictationMic(storage), {
    deviceId: "new-id",
    groupId: "g-usb",
    label: "Shure MV7",
  });

  // Now unplug Shure MV7: returns fallback_to_default WITHOUT deleting localStorage!
  const unpluggedDevices: MediaDevicesLike = {
    enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "builtin", groupId: "g-in", label: "Built-in Mic" },
    ],
  };
  const fallback = await resolvePreferredMicForDictationStart({ storage, mediaDevices: unpluggedDevices });
  assert.equal(fallback.kind, "fallback_to_default");
  assert.deepEqual(readPreferredVoiceDictationMic(storage), {
    deviceId: "new-id",
    groupId: "g-usb",
    label: "Shure MV7",
  });
});

test("VoiceDictationController passes deviceId: { exact } and falls back once on mic_none and mic_busy with info notice", async () => {
  for (const errorCode of ["mic_none", "mic_busy"] as const) {
    const { transport, emitReady, emitFinal } = createFakeTransport();
    const { composer, getValue } = createComposerStub();
    const micCalls: StartVoiceDictationMicOptions[] = [];
    const summaries: VoiceDictationSessionSummary[] = [];

    const controller = new VoiceDictationController({
      transport,
      composer,
      resolvePreferredMic: () => ({ kind: "preferred", deviceId: "usb-mic-42" }),
      startMic: async (options): Promise<VoiceDictationMicCapture> => {
        micCalls.push(options);
        if (micCalls.length === 1) {
          throw new DictationMicError(errorCode, `${errorCode} on preferred mic`, {
            step: "getUserMedia",
            rawErrorName: errorCode === "mic_none" ? "OverconstrainedError" : "NotReadableError",
          });
        }
        return { flushAndStop: async () => {}, stopImmediately: () => {} };
      },
      acquireReloadHold: () => () => {},
      onSessionComplete: (summary) => summaries.push(summary),
    });

    await controller.start({ serverId: "srv-1" });

    assert.equal(micCalls.length, 2, `expected 1 exact attempt + 1 fallback retry for ${errorCode}`);
    assert.deepEqual(micCalls[0].audioConstraints, { deviceId: { exact: "usb-mic-42" } });
    assert.equal(micCalls[0].deviceId, undefined);
    assert.equal(micCalls[1].audioConstraints?.deviceId, undefined);
    assert.equal(micCalls[1].deviceId, undefined);

    assert.equal(controller.getState().phase, "listening");
    assert.equal(controller.getState().error, null);
    assert.deepEqual(controller.getState().infoNotice, { kind: "mic_fallback_to_default" });

    // Dictation turn is NOT lost: transcripts insert normally.
    emitReady();
    emitFinal("hello after fallback");
    assert.equal(getValue(), "hello after fallback");

    // Dismissing info notice clears it cleanly.
    controller.clearInfoNotice();
    assert.equal(controller.getState().infoNotice, null);

    controller.dispose("reset");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.micFailureStep, null);
    assert.equal(summaries[0]!.rawErrorName, null);
  }
});

test("VoiceDictationController never loops infinitely when fallback also fails and never retries on mic_permission", async () => {
  // 1. Both preferred and fallback fail -> max 2 startMic calls, enters error state with Attempt 2 diagnostics, no infoNotice.
  {
    const { transport } = createFakeTransport();
    const { composer } = createComposerStub();
    const summaries: VoiceDictationSessionSummary[] = [];
    let attempts = 0;

    const controller = new VoiceDictationController({
      transport,
      composer,
      resolvePreferredMic: () => ({ kind: "preferred", deviceId: "usb-missing" }),
      startMic: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new DictationMicError("mic_none", "preferred missing", {
            step: "getUserMedia",
            rawErrorName: "OverconstrainedError",
          });
        }
        throw new DictationMicError("mic_busy", "default mic busy", {
          step: "getUserMedia",
          rawErrorName: "NotReadableError",
        });
      },
      acquireReloadHold: () => () => {},
      onSessionComplete: (summary) => summaries.push(summary),
    });

    await controller.start({ serverId: "srv-1" });
    assert.equal(attempts, 2);
    assert.equal(controller.getState().phase, "error");
    assert.equal(controller.getState().error?.code, "mic_busy");
    assert.equal(controller.getState().infoNotice, null);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.errorCode, "mic_busy");
    assert.equal(summaries[0]!.micFailureStep, "getUserMedia");
    assert.equal(summaries[0]!.rawErrorName, "NotReadableError");
    controller.dispose("reset");
  }

  // 2. Permission denial (mic_permission) does NOT retry.
  {
    const { transport } = createFakeTransport();
    const { composer } = createComposerStub();
    let attempts = 0;

    const controller = new VoiceDictationController({
      transport,
      composer,
      resolvePreferredMic: () => ({ kind: "preferred", deviceId: "usb-denied" }),
      startMic: async () => {
        attempts += 1;
        throw new DictationMicError("mic_permission", "denied");
      },
      acquireReloadHold: () => () => {},
      onSessionComplete: () => {},
    });

    await controller.start({ serverId: "srv-1" });
    assert.equal(attempts, 1);
    assert.equal(controller.getState().phase, "error");
    assert.equal(controller.getState().error?.code, "mic_permission");
    assert.equal(controller.getState().infoNotice, null);
    controller.dispose("reset");
  }
});

test("Voice dictation Settings tab and preference helpers never import @holtjs/live eagerly", () => {
  const srcRoot = resolve(import.meta.dirname, "../../..");
  for (const relPath of [
    "features/composer/voiceDictationMicPreferences.ts",
    "features/settings/voice-dictation/ThisDeviceVoiceDictationCard.tsx",
    "features/settings/voice-dictation/VoiceDictationTabContent.tsx",
  ]) {
    const code = readFileSync(resolve(srcRoot, relPath), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.equal(
      code.includes("@holtjs/live"),
      false,
      `${relPath} must NOT import @holtjs/live (keeps dictation SDK lazy / 0 KB cold boot)`,
    );
  }
});
