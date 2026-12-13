import assert from "node:assert/strict";
import { test } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildConstructedPanel, buildConstructedPanelFromSummary, formatConstructedPanel, isSensitivePath, maskSecrets } from "./wakeBriefingPanel";
import { emptySessionSummary } from "./agentHost/oarSessionSummary";

// Values assembled at run time so secret scanners do not read the samples as real keys.
const GH_TOKEN = ["ghp", "FAKEfakeFAKEfake1234567890abcd"].join("_");
const ENV_SECRET = "s3cr3t-env-VALUE-9f8e7d";
// A value no token shape matches: only withholding the file keeps it out.
const PLAIN_VALUE = "plainvalue-QX7Z";
const ENV_BODY = `PLAIN_SETTING=${PLAIN_VALUE}\nDATABASE_URL=postgres://app:${ENV_SECRET}@db:5432/app\nGITHUB_TOKEN=${GH_TOKEN}\n`;
// Secrets inside a file whose name says nothing about them, in shapes the
// masker learned here: an env-style *_PASS, a URL password, ~/.aws/credentials' form.
const INNOCENT_BODY = `# Setup notes\nexport DATABASE_PASS=${ENV_SECRET}\nmirror https://bot:${ENV_SECRET}@git.example.com/x\naws_secret_access_key = ${ENV_SECRET}\nclone with ${GH_TOKEN}\nkeep this line\n`;

function record(type: "assistant" | "user", blocks: unknown[], ts = "2026-08-30T00:00:00.000Z") {
  return JSON.stringify({ type, timestamp: ts, message: { content: blocks } });
}

function transcript(lines: string[]): string {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "wake-panel-secrets-")), "session.jsonl");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function assertNoSecret(panel: string): void {
  // Prefixes, not whole values: a line cut at 44 or 60 characters could leak the start of one.
  assert.ok(!panel.includes(ENV_SECRET.slice(0, 6)), "no part of the .env / innocent-file value appears");
  assert.ok(!panel.includes(GH_TOKEN.slice(0, 8)), "no part of the token appears");
  assert.ok(!panel.includes(PLAIN_VALUE.slice(0, 6)), "no part of the .env's plain value appears");
}

test.each([
  [".env", true], ["app/.env", true], [".env.local", true], [".env.production", true], ["deploy/prod.env", true],
  [".npmrc", true], ["/home/u/.netrc", true], [".pgpass", true], [".git-credentials", true],
  ["/home/u/.ssh/id_rsa", true], ["keys/id_ed25519", true], ["id_ecdsa", true], ["id_dsa", true],
  ["certs/client.p12", true], ["a.pfx", true], ["release.jks", true], ["app.keystore", true], ["tls.key", true], ["tls.pem", true],
  ["credentials.json", true], ["gcp/service-account-prod.json", true],
  ["/home/u/.aws/credentials", true], ["/home/u/.aws/config", true], ["/home/u/.ssh/known_hosts", true], ["/home/u/.gnupg/pubring.kbx", true],
  [".envrc", true], ["/etc/nginx/.htpasswd", true], ["/home/u/.ssh/.env.example", true],
  ["/home/u/.docker/config.json", true], ["/home/u/.kube/config", true], ["C:\\Users\\u\\.aws\\credentials", true],
  ["notes/secret-plan.md", true], ["db_password.txt", true], ["api-token.txt", true], ["CREDENTIALS.md", true],
  ["secrets/db.yaml", true], ["/home/u/.credentials/x.yaml", true],
  ["/var/tmp/wake-panel-secrets-ws-1/notes/plan.md", false], ["/home/u/tokenizer-work/src/a.ts", false],
  [".env.example", false], ["app/.env.sample", false], [".env.template", false],
  ["/home/u/.ssh/id_rsa.pub", false], ["keys/id_ed25519.pub", false],
  ["notes/plan.md", false], ["src/config.json", false], ["environment.ts", false], [".envrc.md", false], ["kube/config.yaml", false],
])("isSensitivePath(%s) is %s", (filePath, expected) => {
  assert.equal(isSensitivePath(filePath), expected);
});

test("maskSecrets masks env-style secret assignments and URL passwords, and leaves ordinary code alone", () => {
  assert.equal(maskSecrets("AWS_SECRET_ACCESS_KEY=abcdef123456"), "AWS_SECRET_ACCESS_KEY=***");
  assert.equal(maskSecrets('export DB_PASSWORD="hunter2hunter2"'), 'export DB_PASSWORD="***"');
  assert.equal(maskSecrets("DATABASE_PASS=hunter2hunter2"), "DATABASE_PASS=***");
  assert.equal(maskSecrets("postgres://app:hunter2@db:5432/app"), "postgres://app:***@db:5432/app");
  assert.equal(maskSecrets("aws_secret_access_key = wJalrXUtnFEMI"), "aws_secret_access_key = ***");
  assert.equal(maskSecrets("secret_key_base: 0123456789abcdef"), "secret_key_base: ***");
  // Quoted keys and quoted values (JSON, YAML).
  assert.equal(maskSecrets('{"password": "hunter2hunter2"}'), '{"password": "***"}');
  assert.equal(maskSecrets('{"apiKey": "abcdef1234567890"}'), '{"apiKey": "***"}');
  assert.equal(maskSecrets('{"client_secret": "abcdef1234567890"}'), '{"client_secret": "***"}');
  assert.equal(maskSecrets('token: "abcdef1234567890"'), 'token: "***"');
  assert.equal(maskSecrets('api_key: "abcdef1234567890"'), 'api_key: "***"');
  assert.equal(maskSecrets("{'private_key': 'abcdef1234567890', 'access-key': 'abcdef1234567890'}"), "{'private_key': '***', 'access-key': '***'}");
  assert.equal(maskSecrets("Authorization: Basic dXNlcjpodW50ZXIyaHVudGVy"), "Authorization: Basic ***");
  // Code constants and type fields with a secret word in the name stay as written.
  const code = [
    "const sortKey = compareItems(a, b);",
    "const DEFAULT_PANEL_BUDGET_TOKENS = 8_000;",
    "call({ MAX_TOKENS: maxTokens });",
    "case PRIMARY_KEY: return row;",
    "fetch(`https://example.com/a:b`)",
  ].join("\n");
  assert.equal(maskSecrets(code), code);
});

test("a .env from both sources (transcript residue and live re-read) is named with a note, never shown; an innocent file's secret is masked", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "wake-panel-secrets-ws-"));
  mkdirSync(path.join(ws, "notes"));
  writeFileSync(path.join(ws, ".env"), ENV_BODY); // on disk: the live re-read source
  writeFileSync(path.join(ws, "notes", "setup.md"), INNOCENT_BODY);
  const gone = path.join(ws, "notes", "gone.md"); // never on disk: only its transcript residue remains
  const lines = [
    record("assistant", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: path.join(ws, ".env") } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t1", content: ENV_BODY }]),
    record("assistant", [{ type: "tool_use", id: "t2", name: "Write", input: { file_path: path.join(ws, "app", ".env.local"), content: ENV_BODY } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    record("assistant", [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "cat .env" } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t3", content: ENV_BODY }]),
    record("assistant", [{ type: "tool_use", id: "t3b", name: "Grep", input: { pattern: "PLAIN", path: ".env", output_mode: "content" } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t3b", content: ENV_BODY }]),
    record("assistant", [{ type: "tool_use", id: "t3c", name: "MultiEdit", input: { file_path: path.join(ws, ".env"), edits: [{ old_string: "x", new_string: `PLAIN_SETTING=${PLAIN_VALUE}` }] } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t3c", content: "ok" }]),
    record("assistant", [{ type: "tool_use", id: "t4", name: "Read", input: { file_path: path.join(ws, "notes", "setup.md") } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t4", content: INNOCENT_BODY }]),
    record("assistant", [{ type: "tool_use", id: "t5", name: "Write", input: { file_path: gone, content: INNOCENT_BODY } }]),
    record("user", [{ type: "tool_result", tool_use_id: "t5", content: "ok" }]),
  ];
  for (const warm of [false, true]) {
    const panel = String(await buildConstructedPanel({ transcriptPath: transcript(lines), workspacePath: ws, warm }));
    assertNoSecret(panel);
    assert.match(panel, /<object name="[^"]*\/\.env" touched="\d+x"[^>]* note="contents withheld \(looks like a secret file\)"\/>/);
    assert.match(panel, /<object name="[^"]*\/app\/\.env\.local" touched="\d+x"[^>]* note="contents withheld \(looks like a secret file\)"\/>/);
    // The innocent files keep their bodies, masked: re-read live and from residue.
    assert.match(panel, /setup\.md" touched="\d+x" freshness="current — re-read just now">[\s\S]*DATABASE_PASS=\*\*\*/);
    // An action on a secret file shows its tool and path only.
    assert.match(panel, /Bash\(command=\[withheld\]\) → \[withheld\]/);
    assert.match(panel, /Grep\(pattern=\[withheld\] path=\.env output_mode=\[withheld\]\) → \[withheld\]/);
    assert.match(panel, /MultiEdit\(file_path=[^ ]+ edits=\[withheld\]\)/);
    assert.match(panel, /Write\(file_path=[^ ]+ content=\[withheld\]\) → \[withheld\]/);
    assert.match(panel, /gone\.md" touched="\d+x" freshness="[^"]*may be stale">[\s\S]*keep this line/);
  }
});

test("the summary build withholds a .env it would re-read and masks a secret in an innocent file", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "wake-panel-secrets-summary-"));
  mkdirSync(path.join(ws, "notes"));
  writeFileSync(path.join(ws, ".env.local"), ENV_BODY);
  writeFileSync(path.join(ws, "notes", "setup.md"), INNOCENT_BODY);
  const at = "2026-11-03T09:27:00.000Z";
  const panel = String(await buildConstructedPanelFromSummary({
    workspacePath: ws,
    summary: {
      ...emptySessionSummary("codex", "sess-2", Date.parse("2026-11-03T09:30:00.000Z")),
      actions: [{ sessionId: "sess-2", at, tool: "shell", summary: "cat .env.local notes/setup.md", paths: [".env.local", "notes/setup.md"], result: "ok", mutating: false }],
      files: [
        { sessionId: "sess-2", path: ".env.local", lastAt: at, touches: 1, last: "read" },
        { sessionId: "sess-2", path: "notes/setup.md", lastAt: at, touches: 1, last: "read" },
      ],
    },
  }));
  assertNoSecret(panel);
  assert.match(panel, /<object name="\.env\.local" touched="1x"[^>]* note="contents withheld \(looks like a secret file\)"\/>/);
  assert.match(panel, /<object name="notes\/setup.md" touched="1x" freshness="current — re-read just now">[\s\S]*keep this line/);
});

test("the formatter masks every body and withholds a secret file's body whichever source holds it", () => {
  const objects = [
    { name: "/ws/.env", touches: 2, lastTs: null, isFile: true, transcriptBody: ENV_BODY, rereadBody: ENV_BODY, inPlay: true },
    { name: "/ws/notes/live.md", touches: 2, lastTs: null, isFile: true, transcriptBody: null, rereadBody: INNOCENT_BODY, inPlay: true },
    { name: "/ws/notes/residue.md", touches: 2, lastTs: null, isFile: true, transcriptBody: INNOCENT_BODY, rereadBody: null, inPlay: true },
  ];
  const panel = String(formatConstructedPanel({ messages: [], objects, tail: [], totalActions: 0, budgetTokens: 8_000 }));
  assertNoSecret(panel);
  assert.match(panel, /<object name="\/ws\/\.env" touched="2x" note="contents withheld \(looks like a secret file\)"\/>/);
  assert.equal(panel.split("keep this line").length - 1, 2, "both innocent bodies still show");
});
