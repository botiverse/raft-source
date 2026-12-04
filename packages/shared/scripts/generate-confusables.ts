// Generates src/generated/confusables.ts, the UTS #39 confusables mapping
// (prototype of each source code point) that handleSkeleton.ts uses to compute
// skeleton(). The table is pinned to one Unicode version and its SHA-256: a new
// version is a deliberate change (update both constants, regenerate, and have
// the existing handles recounted against the new keys before it ships).
//
//   pnpm --filter @botiverse/raft-shared generate:confusables [--file confusables.txt]
//
// Without --file it downloads the table from unicode.org.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_VERSION = "16.0.0";
const SOURCE_URL = `https://www.unicode.org/Public/security/${UNICODE_VERSION}/confusables.txt`;
const SOURCE_SHA256 = "95bd0aad6dced5ebc63436f459c06ab21a8d107cd842fb57f5c3a1e91bca8611";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = path.join(root, "src", "generated", "confusables.ts");

const fileArg = process.argv.indexOf("--file");
const text = fileArg >= 0
  ? readFileSync(process.argv[fileArg + 1]!, "utf8")
  : await (await fetch(SOURCE_URL)).text();
const digest = createHash("sha256").update(text, "utf8").digest("hex");
if (digest !== SOURCE_SHA256) {
  throw new Error(`confusables.txt SHA-256 is ${digest}, expected ${SOURCE_SHA256} (Unicode ${UNICODE_VERSION})`);
}
if (!text.includes(`# Version: ${UNICODE_VERSION}`)) {
  throw new Error(`confusables.txt is not version ${UNICODE_VERSION}`);
}

const hex = (codePoints: string) => codePoints.trim().split(/\s+/).map((cp) => {
  if (!/^[0-9A-F]{4,6}$/.test(cp)) throw new Error(`bad code point ${cp}`);
  return cp.replace(/^0+(?=.)/, "");
});

const entries: string[] = [];
const seen = new Set<string>();
for (const line of text.replace(/^﻿/, "").split("\n")) {
  const data = line.split("#")[0]!.trim();
  if (!data) continue;
  const [source, target, type] = data.split(";").map((field) => field.trim());
  if (!source || !target || type !== "MA") throw new Error(`unexpected line: ${line}`);
  const [sourceHex, ...extra] = hex(source);
  if (extra.length > 0) throw new Error(`multi-code-point source: ${line}`);
  if (seen.has(sourceHex!)) throw new Error(`duplicate source ${sourceHex}`);
  seen.add(sourceHex!);
  entries.push(`${sourceHex}:${hex(target).join(" ")}`);
}

const chunks: string[] = [];
for (let i = 0; i < entries.length; i += 12) chunks.push(`  ${JSON.stringify(entries.slice(i, i + 12).join(";") + ";")}`);

writeFileSync(outputPath, [
  "// GENERATED FILE - DO NOT EDIT DIRECTLY.",
  `// Source: ${SOURCE_URL} (SHA-256 ${SOURCE_SHA256})`,
  "// Regenerate: pnpm --filter @botiverse/raft-shared generate:confusables",
  "// © Unicode, Inc. Used under the Unicode License v3 (https://www.unicode.org/license.txt).",
  "",
  `export const CONFUSABLES_UNICODE_VERSION = ${JSON.stringify(UNICODE_VERSION)};`,
  `export const CONFUSABLES_ENTRY_COUNT = ${entries.length};`,
  "",
  "/** `source:target;` pairs, code points in hex (a target may be several, space-separated). */",
  "export const CONFUSABLES_TABLE =",
  chunks.join(" +\n") + ";",
  "",
].join("\n"));
console.log(`wrote ${entries.length} mappings to ${path.relative(process.cwd(), outputPath)}`);
