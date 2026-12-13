import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  computeVoiceDictationEditRatio,
  extractVoiceDictationDictionaryCandidates,
  sanitizeVoiceDictationPersonalTermForInjection,
  validateVoiceDictationDictionaryTerm,
  VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS,
  VOICE_DICTATION_DICTIONARY_LIMITS,
  VOICE_DICTATION_FIXED_GLOSSARY,
  type ExtractedVoiceDictationCandidate,
  type VoiceDictationDictionaryTermValidationResult,
} from "./voiceDictationDictionary";

type TermValidationVector = {
  id: string;
  why: string;
  input: string;
  expected: VoiceDictationDictionaryTermValidationResult;
};

type ExtractVector = {
  id: string;
  why: string;
  dictatedText: string;
  sentText: string;
  existingTerms?: string[];
  fixedGlossary?: string[];
  expected: ExtractedVoiceDictationCandidate[];
};

const vectorsPath = fileURLToPath(
  new URL("./testVectors/voiceDictationDictionaryDiff.vectors.json", import.meta.url),
);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
  termValidationCases: TermValidationVector[];
  extractCases: ExtractVector[];
};

test("replays every cross-platform dictionary term validation vector and covers every invalid reason", () => {
  const seenReasons = new Set<string>();
  for (const vector of vectors.termValidationCases) {
    const actual = validateVoiceDictationDictionaryTerm(vector.input);
    assert.deepEqual(actual, vector.expected, `term vector ${vector.id}: ${vector.why}`);
    if (!actual.ok) seenReasons.add(actual.reason);
  }
  for (const reason of VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS) {
    assert.ok(seenReasons.has(reason), `missing validation vector for invalid reason ${reason}`);
  }
});

test("replays every cross-platform post-send edit-diff candidate extraction vector", () => {
  assert.ok(vectors.extractCases.length >= 20);
  for (const vector of vectors.extractCases) {
    const actual = extractVoiceDictationDictionaryCandidates({
      dictatedText: vector.dictatedText,
      sentText: vector.sentText,
      ...(vector.existingTerms ? { existingTerms: vector.existingTerms } : {}),
      ...(vector.fixedGlossary ? { fixedGlossary: vector.fixedGlossary } : {}),
    });
    assert.deepEqual(actual, vector.expected, `extract vector ${vector.id}: ${vector.why}`);
  }
});

test("skips messages longer than 2000 code points without throwing or extracting", () => {
  const longBase = "a".repeat(2_001);
  assert.deepEqual(
    extractVoiceDictationDictionaryCandidates({
      dictatedText: `${longBase} scope db`,
      sentText: `${longBase} ScopeDB`,
    }),
    [],
  );
  assert.equal(computeVoiceDictationEditRatio("abc", "abc"), 0);
  assert.equal(computeVoiceDictationEditRatio("abc", ""), 1);
});

test("defense-in-depth injection sanitizer strips control chars and prompt/list delimiters", () => {
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("ScopeDB"), "ScopeDB");
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("  Scope\u200bDB\n"), "ScopeDB");
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("<terms>ScopeDB</terms>"), "ScopeDB");
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("ScopeDB,Raft"), "ScopeDBRaft");
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("<system>"), undefined);
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("`a`"), undefined);
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("one two three four five six seven"), undefined);
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("<>`,"), undefined);
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("a".repeat(61)), undefined);
  assert.equal(sanitizeVoiceDictationPersonalTermForInjection("\ud800ScopeDB"), "ScopeDB");
  assert.deepEqual(validateVoiceDictationDictionaryTerm("\ud800a"), { ok: false, reason: "control_chars" });
  const astralTerm = "\u{20000}".repeat(40);
  const astralValidated = validateVoiceDictationDictionaryTerm(astralTerm);
  assert.equal(astralValidated.ok, true);
});

test("dictionary limits constants match approved budget and fixed glossary is intact", () => {
  assert.deepEqual(VOICE_DICTATION_DICTIONARY_LIMITS, {
    maxEntries: 200,
    maxTermCodePoints: 60,
    hotwordMaxCodePoints: 20,
    maxInjectedHot: 40,
    maxInjectedTerms: 80,
  });
  assert.ok(VOICE_DICTATION_FIXED_GLOSSARY.includes("Raft"));
  assert.ok(VOICE_DICTATION_FIXED_GLOSSARY.includes("Action Card"));
});
