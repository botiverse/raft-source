// The generic system notice (systemNotice.ts): its shared vectors (which the
// web and the mobile App also run), its copy table, and the English record a
// server writes from it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionCardTemplateTokens } from "./actionCardSpec";
import { DISPLAY_LOCALES } from "./displayLocales";
import {
  formatSystemNoticeDuration,
  readSystemNotice,
  renderSystemNoticeLine,
  systemNoticeEnglishContent,
  systemNoticeLineText,
  systemNoticeMetadata,
  SYSTEM_NOTICE_LIMITS,
} from "./systemNotice";
import { SYSTEM_NOTICE_MESSAGES, systemNoticeLine, type SystemNoticeMessageEntry } from "./systemNoticeMessages";

const here = dirname(fileURLToPath(import.meta.url));
const vectorBytes = readFileSync(join(here, "systemNotice.v1.vector.json"));
const vectors = JSON.parse(vectorBytes.toString("utf8")) as {
  contract: string;
  cases: Array<{ name: string; metadata: unknown; verdict: "accept" | "refuse"; parsed?: unknown; rendered?: Record<string, unknown> }>;
};

/** Han, kana, Hangul and the CJK and full-width punctuation blocks. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/u;

test("the vector file is the one the App was given (re-record its sha256 and tell Lagoon when it changes)", () => {
  assert.equal(vectors.contract, "system-notice.v1");
  const recorded = readFileSync(join(here, "systemNotice.v1.vector.sha256"), "utf8").trim().split(/\s+/);
  assert.equal(recorded[1], "systemNotice.v1.vector.json");
  assert.equal(createHash("sha256").update(vectorBytes).digest("hex"), recorded[0],
    "systemNotice.v1.vector.json changed: re-record with `sha256sum systemNotice.v1.vector.json > systemNotice.v1.vector.sha256` in packages/shared/src and tell the App owner (Lagoon) to re-sync.");
  const names = vectors.cases.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "case names are unique");
  assert.ok(vectors.cases.some((entry) => entry.verdict === "accept") && vectors.cases.some((entry) => entry.verdict === "refuse"));
});

test("cases[]: each verdict, read notice and rendered segments is the reader's", () => {
  for (const vector of vectors.cases) {
    const parsed = readSystemNotice(vector.metadata);
    if (vector.verdict === "refuse") {
      assert.equal(parsed, null, `${vector.name}: expected a refusal`);
      continue;
    }
    assert.ok(parsed, `${vector.name}: expected it to be read`);
    assert.deepEqual(parsed, vector.parsed, vector.name);
    for (const [locale, lines] of Object.entries(vector.rendered ?? {})) {
      assert.deepEqual(parsed.lines.map((line) => renderSystemNoticeLine(line, locale)), lines, `${vector.name} in ${locale}`);
    }
    // What a server wrote reads back as written.
    assert.deepEqual(readSystemNotice(JSON.parse(JSON.stringify(parsed))), parsed, `${vector.name}: round trip`);
  }
});

test("the copy table: keys, templates and params are what a reader takes, and its English (the record) has no CJK", () => {
  const entries = Object.entries(SYSTEM_NOTICE_MESSAGES) as Array<[string, SystemNoticeMessageEntry]>;
  assert.ok(entries.length > 0);
  for (const [key, entry] of entries) {
    const placeholders = (template: string) => {
      const tokens = actionCardTemplateTokens(template);
      assert.ok(tokens, `${key}: a template`);
      return [...new Set(tokens.flatMap((token) => ("param" in token ? [token.param] : [])))].sort();
    };
    const english = placeholders(entry.text.en);
    assert.doesNotMatch(entry.text.en, CJK, `${key}: the English template is the row's content`);
    for (const [locale, template] of Object.entries(entry.text)) {
      assert.ok((DISPLAY_LOCALES as readonly string[]).includes(locale), `${key}: ${locale} is a display locale`);
      assert.deepEqual(placeholders(template!), english, `${key} ${locale}: the same params as English`);
    }
    // Every line the table builds is one a reader takes.
    const params = Object.fromEntries(english.map((name) => [name, "x"]));
    const metadata = systemNoticeMetadata([{ ...systemNoticeLine(key as "systemNotice.migration.ownRetryFailed"), ...(english.length > 0 ? { params } : {}) }]);
    assert.deepEqual(readSystemNotice(metadata), metadata, key);
  }
});

test("a line's params are typed: entity references stay references, durations and times are the reader's", () => {
  const agent = { kind: "agent" as const, id: "3f2a1c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", fallback: "Ada" };
  const line = systemNoticeLine("systemNotice.migration.completed.toComputerIn", { agent, source: "Old Box", target: "New Box", duration: { type: "duration", ms: 16 * 60_000 } });
  assert.deepEqual(renderSystemNoticeLine(line, "en"), [
    { text: "Migration completed: " },
    { ref: agent },
    { text: " moved from Old Box to New Box in " },
    { value: { type: "duration", ms: 960_000 } },
    { text: "." },
  ]);
  assert.equal(systemNoticeLineText(line, "en"), "Migration completed: Ada moved from Old Box to New Box in 16 minutes.");
  assert.equal(systemNoticeLineText(line, "en", { nameOf: () => "Ada Lovelace" }), "Migration completed: Ada Lovelace moved from Old Box to New Box in 16 minutes.");
  assert.equal(systemNoticeLineText(line, "zh-tw"), "遷移完成：Ada 已從 Old Box 遷移到 New Box，耗時 16 分鐘。");
  // Not a display locale: English.
  assert.equal(systemNoticeLineText(line, "fr"), systemNoticeLineText(line, "en"));

  assert.equal(formatSystemNoticeDuration(30_000, "en"), "30 seconds");
  assert.equal(formatSystemNoticeDuration(0, "en"), "1 second");
  assert.equal(formatSystemNoticeDuration(89 * 60_000, "en"), "89 minutes");
  assert.equal(formatSystemNoticeDuration(150 * 60_000, "en"), "2.5 hours");
  assert.equal(formatSystemNoticeDuration(150 * 60_000, "es"), "2,5 horas");

  // The record: English, references by fallback, times in UTC with the zone named.
  const at = { key: "systemNotice.test.time", text: { en: "Resets at {at}.", "zh-cn": "{at} 重置。" }, params: { at: { type: "time" as const, epochMs: Date.UTC(2026, 6, 20, 12, 0) } } };
  assert.equal(systemNoticeEnglishContent([line, at]), "Migration completed: Ada moved from Old Box to New Box in 16 minutes.\nResets at Jul 20, 2026, 12:00 PM UTC.");
});

test("systemNoticeMetadata takes 1 to maxLines lines", () => {
  const line = systemNoticeLine("systemNotice.migration.ownRetryFailed");
  assert.throws(() => systemNoticeMetadata([]), RangeError);
  assert.throws(() => systemNoticeMetadata(Array.from({ length: SYSTEM_NOTICE_LIMITS.maxLines + 1 }, () => line)), RangeError);
  assert.equal(systemNoticeMetadata([line]).lines.length, 1);
});
