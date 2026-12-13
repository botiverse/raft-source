import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  VOICE_DICTATION_USED_STORAGE_KEY,
  clearVoiceDictationUsedForTests,
  hasUsedVoiceDictation,
  markVoiceDictationUsed,
} from "../voiceDictationUsageMarker";
import type { VoiceDictationUsageStorageLike } from "../voiceDictationUsageMarker";

function createMemoryStorage(): VoiceDictationUsageStorageLike & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: (key) => { entries.delete(key); },
  };
}

test("hasUsedVoiceDictation / markVoiceDictationUsed persist non-PII marker and reject unexpected values", () => {
  const storage = createMemoryStorage();
  assert.equal(hasUsedVoiceDictation(storage), false);

  markVoiceDictationUsed(storage);
  assert.equal(hasUsedVoiceDictation(storage), true);
  assert.deepEqual([...storage.entries.entries()], [[VOICE_DICTATION_USED_STORAGE_KEY, "1"]]);

  // Corrupted or non-"1" values fail closed to false.
  storage.setItem(VOICE_DICTATION_USED_STORAGE_KEY, "true");
  assert.equal(hasUsedVoiceDictation(storage), false);
  storage.setItem(VOICE_DICTATION_USED_STORAGE_KEY, "0");
  assert.equal(hasUsedVoiceDictation(storage), false);
  storage.setItem(VOICE_DICTATION_USED_STORAGE_KEY, "");
  assert.equal(hasUsedVoiceDictation(storage), false);

  markVoiceDictationUsed(storage);
  assert.equal(hasUsedVoiceDictation(storage), true);
  clearVoiceDictationUsedForTests(storage);
  assert.equal(hasUsedVoiceDictation(storage), false);
});

test("hasUsedVoiceDictation / markVoiceDictationUsed fail closed cleanly when storage is null or throws", () => {
  assert.equal(hasUsedVoiceDictation(null), false);
  assert.doesNotThrow(() => markVoiceDictationUsed(null));
  assert.doesNotThrow(() => clearVoiceDictationUsedForTests(null));

  const throwingStorage: VoiceDictationUsageStorageLike = {
    getItem: () => { throw new Error("SecurityError: storage disabled"); },
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: () => { throw new Error("SecurityError: storage disabled"); },
  };
  assert.equal(hasUsedVoiceDictation(throwingStorage), false);
  assert.doesNotThrow(() => markVoiceDictationUsed(throwingStorage));
  assert.doesNotThrow(() => clearVoiceDictationUsedForTests(throwingStorage));
});

test("voiceDictationUsageMarker never imports @holtjs/live (0 KB cold boot)", () => {
  const code = readFileSync(
    resolve(import.meta.dirname, "../voiceDictationUsageMarker.ts"),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.equal(code.includes("@holtjs/live"), false);
});
