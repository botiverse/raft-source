import assert from "node:assert/strict";
import { VOICE_DICTATION_FEATURE_FLAG_KEY as SHARED_VOICE_DICTATION_FLAG_KEY } from "@botiverse/raft-shared";
import "../../../../tests/helpers/domSetup";
import {
  REGISTERED_SERVER_FEATURE_FLAG_KEYS,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  readServerFeatureFlag,
  resetServerFeatureFlagsForTests,
} from "../../../store/serverFeatureFlags";
import {
  canUseComposerVoiceDictation,
  isVoiceDictationCaptureSupported,
} from "../voiceDictationGate";

test("voice_dictation_v1 is registered in server feature flags and fails closed before evaluation", () => {
  resetServerFeatureFlagsForTests();
  assert.equal(VOICE_DICTATION_FEATURE_FLAG_KEY, SHARED_VOICE_DICTATION_FLAG_KEY);
  assert.equal(VOICE_DICTATION_FEATURE_FLAG_KEY, "voice_dictation_v1");
  assert.ok(REGISTERED_SERVER_FEATURE_FLAG_KEYS.includes(VOICE_DICTATION_FEATURE_FLAG_KEY));
  assert.ok(REGISTERED_SERVER_FEATURE_FLAG_KEYS.length <= 50, "one evaluate batch accepts at most 50 keys");
  assert.equal(readServerFeatureFlag("server-a", VOICE_DICTATION_FEATURE_FLAG_KEY), false);
});

test("canUseComposerVoiceDictation enforces flag-on, non-guest member role, and full composer variant (or an opted-in compact one)", () => {
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: false, serverRole: "member" }), false);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "guest" }), false);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: null }), false);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "member", variant: "compact" }), false);
  // A compact box takes dictation only when it opts in (the Artifact comment box); still flag + member gated.
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "member", variant: "compact", allowCompact: true }), true);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: false, serverRole: "member", variant: "compact", allowCompact: true }), false);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "guest", variant: "compact", allowCompact: true }), false);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "member", disabled: true }), false);

  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "member" }), true);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "admin" }), true);
  assert.equal(canUseComposerVoiceDictation({ flagEnabled: true, serverRole: "owner" }), true);
});

test("isVoiceDictationCaptureSupported checks both getUserMedia and AudioContext availability", () => {
  assert.equal(isVoiceDictationCaptureSupported(undefined), false);
  assert.equal(isVoiceDictationCaptureSupported({}), false);
  assert.equal(
    isVoiceDictationCaptureSupported({
      navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(null) } },
    }),
    false,
  );
  assert.equal(
    isVoiceDictationCaptureSupported({
      navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(null) } },
      AudioContext: function FakeAudioContext() {},
    }),
    true,
  );
  assert.equal(
    isVoiceDictationCaptureSupported({
      navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(null) } },
      webkitAudioContext: function FakeWebkitAudioContext() {},
    }),
    true,
  );
});
