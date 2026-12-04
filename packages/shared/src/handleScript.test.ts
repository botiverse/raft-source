import assert from "node:assert/strict";
import { HANDLE_SCRIPT_NAMES, isSingleScriptHandle } from "./handleScript";
import { validateAgentName, validateAgentNameReason, validateHandle, validateHandleReason, validateName, validateNameReason } from "./index";

const CYRILLIC_O = "о"; // о
const GREEK_OMICRON = "ο"; // ο

test("single-script handles pass, including Latin with one CJK writing system", () => {
  for (const handle of [
    "owner",
    "agent-007_x",
    "中文名字",
    "日本語かなカナ",
    "ラフトー", // U+30FC prolonged sound mark: Hiragana/Katakana extension
    "한국어",
    "한국漢字",
    "bot中文",
    "raftラフト",
    "raft日本語かな",
    "raft한국",
    "ㄅㄆ中文",
    "владелец",
    "αβγ-01",
    "ｏｗｎｅｒ", // fullwidth Latin is still Latin
  ]) {
    assert.equal(isSingleScriptHandle(handle), true, handle);
    assert.equal(validateHandleReason(handle), null, handle);
  }
});

test("handles mixing scripts are refused", () => {
  for (const handle of [
    `${CYRILLIC_O}wner`, // Latin + Cyrillic
    `${GREEK_OMICRON}wner`, // Latin + Greek
    `${CYRILLIC_O}${GREEK_OMICRON}`, // Cyrillic + Greek
    "abcאב", // Latin + Hebrew
    "한국かな", // Hangul + Hiragana: Korean and Japanese are two sets
    "raft한국かな",
    "ㄅかな", // Bopomofo + Hiragana
  ]) {
    assert.equal(isSingleScriptHandle(handle), false, handle);
    assert.deepEqual(validateHandleReason(handle), { code: "mixedScript" }, handle);
  }
});

test("the name rules still come first, and channel names keep the old rule", () => {
  assert.deepEqual(validateHandleReason("1-agent"), { code: "pattern" });
  assert.deepEqual(validateHandleReason(`${CYRILLIC_O}w`, 5), { code: "tooShort", minLength: 5 });
  assert.equal(validateNameReason(`${CYRILLIC_O}wner`), null);
  assert.equal(validateName(`${CYRILLIC_O}wner`, "Channel name"), null);
});

test("agent and human handle sentences name the rule", () => {
  assert.deepEqual(validateAgentNameReason(`${CYRILLIC_O}wner`), { code: "mixedScript" });
  assert.match(validateAgentName(`${CYRILLIC_O}wner`) ?? "", /^Agent name must use letters from one script only/);
  assert.match(validateHandle(`${CYRILLIC_O}wner-x`, "Name", 5) ?? "", /^Name must use letters from one script only/);
  assert.equal(validateHandle("owner", "Name", 5), null);
});

test("every script name compiles, and every letter or number of this runtime is in one of them", () => {
  const tests = HANDLE_SCRIPT_NAMES.map((name) => new RegExp(`^\\p{scx=${name}}$`, "u"));
  const letterOrNumber = /^[\p{L}\p{N}]$/u;
  const neutral = /^[\p{scx=Common}\p{scx=Inherited}]$/u;
  const unlisted: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const char = String.fromCodePoint(cp);
    if (!letterOrNumber.test(char) || neutral.test(char)) continue;
    if (!tests.some((test) => test.test(char))) unlisted.push(cp.toString(16));
  }
  assert.deepEqual(unlisted.slice(0, 10), [], "add the new Unicode script to HANDLE_SCRIPT_NAMES");
});
