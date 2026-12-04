// A CLI error has a code only when a program acts on it (errors.ts
// CLI_ERROR_CODES). These tests hold that line: a registered code names a
// file that really compares it, the codes from before the register only
// shrink, and an error with no code prints none.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { CLI_ERROR_CODES, CliError, LEGACY_CLI_ERROR_CODES, heldOnceCliError } from "./errors";
import { formatErrorEnvelope, renderError } from "./renderer";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

/** How many codes predate the register. Lower it when one moves to CLI_ERROR_CODES or loses its code; never raise it. */
const LEGACY_CODES_AT_MOST = 146;

test("a registered code names a file that compares it", () => {
  for (const [code, reader] of Object.entries(CLI_ERROR_CODES)) {
    assert.ok(reader.does.trim().includes(" "), `${code}: say what the program does with it`);
    const file = path.join(repoRoot, reader.file);
    assert.ok(existsSync(file), `${code}: ${reader.file} does not exist`);
    assert.ok(!/\.(test|spec)\./.test(reader.file), `${code}: a test is not a reader`);
    const source = readFileSync(file, "utf8");
    // Compared, not produced: `=== "CODE"`, `!== "CODE"`, `case "CODE"`, or a list it is looked up in
    // (`[..., "CODE"].includes(`, or a list assigned to a name that the file then looks up: `NAME = [..., "CODE"]` … `NAME.includes(`).
    const compared = new RegExp(`(===|!==|case)\\s*"${code}"|"${code}"\\s*(===|!==)|includes\\(\\s*"${code}"|\\[[^\\]]*"${code}"[^\\]]*\\]\\.includes`);
    const lists = [...source.matchAll(new RegExp(`(\\w+)\\s*(?::[^=\\n]*)?=\\s*\\[[^\\]]*"${code}"[^\\]]*\\]`, "g"))].map((match) => match[1]!);
    const listLookedUp = lists.some((name) => new RegExp(`\\b${name}\\.(includes|has|indexOf)\\(`).test(source));
    assert.ok(compared.test(source) || listLookedUp, `${code}: ${reader.file} no longer compares it; remove the entry (and the code) or name its reader`);
  }
});

test("the codes from before the register only shrink, and none is in both lists", () => {
  assert.ok(
    LEGACY_CLI_ERROR_CODES.length <= LEGACY_CODES_AT_MOST,
    `LEGACY_CLI_ERROR_CODES grew to ${LEGACY_CLI_ERROR_CODES.length}: a new code goes in CLI_ERROR_CODES with its reader, or the error has no code`,
  );
  assert.equal(LEGACY_CLI_ERROR_CODES.length, LEGACY_CODES_AT_MOST, "it shrank: lower LEGACY_CODES_AT_MOST to match");
  assert.equal(new Set(LEGACY_CLI_ERROR_CODES).size, LEGACY_CLI_ERROR_CODES.length, "no code twice");
  const registered = new Set<string>(Object.keys(CLI_ERROR_CODES));
  assert.deepEqual(LEGACY_CLI_ERROR_CODES.filter((code) => registered.has(code)), []);
});

test("an error with no code prints its sentence and its next step, in text and in JSON", () => {
  const held = heldOnceCliError({ message: "Held — not sent. Push plan.md as an artifact instead.", nextAction: "raft artifact push /abs/dir" });
  assert.equal(held.code, undefined);
  assert.equal(formatErrorEnvelope(held), "Error: Held — not sent. Push plan.md as an artifact instead.\nNext action: raft artifact push /abs/dir\n");

  let written = "";
  const io = { stdout: { write: () => true }, stderr: { write: (chunk: string) => { written += chunk; return true; } } };
  const json = new CliError({ message: "Nothing to do.", outputMode: "json" });
  renderError(io as never, json);
  const payload = JSON.parse(written) as { ok: boolean; error: Record<string, unknown> };
  assert.equal(payload.ok, false);
  assert.equal("code" in payload.error, false, "no code key at all, not a null or an empty one");
  assert.equal(payload.error.message, "Nothing to do.");

  // A registered code still prints.
  assert.match(formatErrorEnvelope(new CliError({ code: "RATE_LIMITED", message: "Wait 5 seconds." })), /^Error: Wait 5 seconds\.\nCode: RATE_LIMITED\n/);
});
