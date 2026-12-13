// #wg-apps-ux:#61 (PR C): while the Server flag `mcp_account_model` is on, the old model's access
// writes answer 409 `managed_mcp_legacy_write_retired`: an assignment's `enabled`, a pin, the App's
// default Connection (`is_server_default`), the vouch, and a new shared Connection. `allowed_tools`
// stays writable (page "MCP 账号结构": "照旧生效，这次不进新结构").
//
// Every site in server code that writes one of those is listed below with how it is handled. A new
// writer (or a writer moved to another function) fails this test until it is classified here, and a
// guarded function that loses its guard fails too.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";

const SERVER_ROOT = path.resolve(__dirname, "../..");

type WriteKind = "assignments" | "server_default" | "vouch" | "credential_insert";

// Limit (Warden ec6ff19b): each pattern is matched line by line, so a write split over lines
// (`.insert(\n  managedMcpAssignments)`), a schema-qualified table (`"public"."managed_mcp_assignments"`)
// or raw SQL on `is_server_default` slips past it. None existed when this was written (a repo grep
// found no writer it misses); keep writers on one line, or extend the patterns.
const WRITE_PATTERNS: Record<WriteKind, RegExp> = {
  // managed_mcp_assignments: `enabled`, `connection_mode` / `bound_connection_id` (the pin), `allowed_tools`.
  assignments: /\.(insert|update|delete)\(managedMcpAssignments\)|(INSERT INTO|UPDATE|DELETE FROM)\s+managed_mcp_assignments/i,
  server_default: /isServerDefault: true\b/,
  // managed_mcp_servers.server_vouched_at (MCP files only: oauthService's is the Integration Apps' own).
  vouch: /serverVouchedAt: sql/,
  // A new Connection: shared ones are the old model's; personal ones stay.
  credential_insert: /\.insert\(managedMcpCredentials\)/,
};

type Handling =
  /** The function itself calls `token` before (or as part of) the write. */
  | { guard: string; in?: string; also?: Array<{ in: string; guard: string }> }
  /** Left writable while the flag is on, and why. */
  | { harmless: string }
  /**
   * The account model's own dual-write (#wg-apps-ux:#61: "old columns keep being written; old APIs
   * stay read-only for mobile"): reached only from the account routes, which answer 404 unless the
   * flag is on. `writes` says what it mirrors.
   */
  | { mirror: string };

const ASSERT = "assertMcpLegacyWriteAllowed(";
const ADOPT = "adoptNewDefaultAsMcpSharedAccountOrRefuse(";

/** `file#function#kind` → [count, handling]. */
const EXPECTED: Record<string, [number, Handling]> = {
  "src/services/managedMcpService.ts#setManagedMcpAssignment#assignments": [1, { guard: ASSERT }],
  "src/services/managedMcpService.ts#writeManagedMcpAssignments#assignments": [1, { guard: ASSERT }],
  "src/services/managedMcpService.ts#applyMcpAppServerChange#assignments": [1, {
    harmless: "an endpoint change to auth mode none deletes every Connection; its pins go back to the default with them (cleanup, not access)",
  }],
  "src/services/managedMcpService.ts#newConnectionFields#server_default": [1, {
    // Only createManagedMcpServer and updateManagedMcpServer use it; both adopt the new default.
    guard: ADOPT,
    in: "createManagedMcpServer",
    also: [{ in: "updateManagedMcpServer", guard: ADOPT }],
  }],
  "src/services/managedMcpService.ts#createManagedMcpServer#credential_insert": [1, { guard: ADOPT }],
  "src/services/managedMcpService.ts#updateManagedMcpServer#credential_insert": [1, { guard: ADOPT }],
  "src/services/managedMcpService.ts#vouchAtCreation#vouch": [1, {
    harmless: "the vouch stamped on a new App by its creator; the account model never reads the vouch",
  }],
  "src/services/managedMcpAppService.ts#setMcpAppServerVouch#vouch": [1, { guard: ASSERT }],
  "src/services/managedMcpConnectionService.ts#setServerDefaultConnection#server_default": [1, { guard: ASSERT }],
  "src/services/managedMcpConnectionService.ts#createManagedMcpHeaderConnection#credential_insert": [1, { guard: ASSERT }],
  // The OAuth start: a new shared name, "make it the default" and shared pins are refused by the start
  // itself; "authorize this App" with no default adopts the new default as the shared account.
  "src/services/managedMcpOAuthService.ts#resolveStartTarget#credential_insert": [2, {
    guard: "adoptNewDefaultAsMcpSharedAccount(",
    also: [{ in: "startManagedMcpOAuthConnection", guard: "\"shared_connection\"" }],
  }],
  "src/services/managedMcpOAuthService.ts#resolveStartTarget#server_default": [1, { guard: "adoptNewDefaultAsMcpSharedAccount(" }],
  "src/services/managedMcpAccountApi.ts#mirrorExclusionsToAssignments#assignments": [2, {
    mirror: "an exclusion is enabled = false on the agent's assignment, none left enabled = true; a removed dead-pin exclusion drops the dead pin",
  }],
  "src/services/managedMcpAccountApi.ts#mirrorSharedAccountAsDefault#server_default": [1, {
    mirror: "the App's shared account is its default Connection",
  }],
  "src/services/managedMcpSharedAccountSwap.ts#swapMcpSharedAccountConnection#server_default": [1, {
    mirror: "a shared account signed in again through a new Connection (#proj-apps:#143): the new one becomes the default as it becomes the account",
  }],
  "src/services/managedMcpSharedAccountSwap.ts#swapMcpSharedAccountConnection#assignments": [1, {
    mirror: "an old-model pin on the shared account's old Connection follows the account to its new one",
  }],
  "src/services/managedMcpConnectionService.ts#createMcpSharedHeaderAccount#credential_insert": [1, {
    mirror: "a new shared API-key account, written as the App's shared account and its default",
  }],
  "src/services/managedMcpConnectionService.ts#createMcpSharedHeaderAccount#server_default": [1, {
    mirror: "a new shared API-key account is the App's default (unless added as a named one: never the default)",
  }],
  // #61 round 2: several shared accounts per App.
  "src/services/managedMcpAccountApi.ts#insertNamedSharedAccount#credential_insert": [1, {
    mirror: "another (named, non-default) shared account's Connection: is_server_default false, no Agents until named",
  }],
  "src/services/managedMcpAccountApi.ts#setMcpSharedAccountAgents#assignments": [1, {
    mirror: "an Agent named on a non-default shared account is an old-model pin on its Connection",
  }],
  "src/services/managedMcpAccountApi.ts#unpinOldAssignments#assignments": [1, {
    mirror: "an Agent no longer named on a shared account (taken off, the account removed or made the default) loses the old-model pin",
  }],
};

/** Callers that apply an old write on someone's behalf and must check the flag themselves. */
const GUARDED_ELSEWHERE: Array<{ file: string; fn: string; token: string; why: string }> = [
  { file: "src/services/managedMcpConnectionService.ts", fn: "createManagedMcpHeaderConnection", token: "\"shared_connection\"", why: "a new shared API-key Connection" },
  { file: "src/services/managedMcpConnectionService.ts", fn: "completeManagedMcpOAuthCallback", token: "mcpAccountModelEnabled(", why: "the callback's make-default is dropped while the flag is on" },
  { file: "src/services/managedMcpAccountsService.ts", fn: "setMcpConnectionAgents", token: ASSERT, why: "shared pins and \"all agents\" through the agents API" },
  { file: "src/services/managedMcpOAuthService.ts", fn: "startManagedMcpOAuthConnection", token: "\"server_default\"", why: "a shared sign-in started to become the default" },
  { file: "src/services/managedMcpOAuthService.ts", fn: "startManagedMcpOAuthConnection", token: "\"pin\"", why: "a shared sign-in started to pin agents" },
];

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(full));
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

const FUNCTION_START = /^(?:export )?(?:async )?function\*? (\w+)/;

function enclosingFunction(lines: string[], index: number): string {
  for (let i = index; i >= 0; i -= 1) {
    const match = FUNCTION_START.exec(lines[i]!);
    if (match) return match[1]!;
  }
  return "<module>";
}

/** A top-level function's text: from its line to the next top-level declaration. */
function functionBody(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => FUNCTION_START.exec(line)?.[1] === name);
  assert.notEqual(start, -1, `function ${name} not found`);
  let end = start + 1;
  while (end < lines.length && !/^(?:export |async |function |const |let |type |interface |class )/.test(lines[end]!)) end += 1;
  return lines.slice(start, end).join("\n");
}

test("every old MCP access writer is classified, and each guarded one checks the account-model flag", async () => {
  const found: Record<string, number> = {};
  const texts = new Map<string, string>();
  for (const dir of ["src", "scripts"]) {
    for (const file of await sourceFiles(path.join(SERVER_ROOT, dir))) {
      const rel = path.relative(SERVER_ROOT, file);
      const text = await readFile(file, "utf8");
      texts.set(rel, text);
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        for (const [kind, pattern] of Object.entries(WRITE_PATTERNS) as Array<[WriteKind, RegExp]>) {
          if (!pattern.test(line)) continue;
          if (kind === "vouch" && !path.basename(rel).startsWith("managedMcp")) continue;
          const key = `${rel}#${enclosingFunction(lines, index)}#${kind}`;
          found[key] = (found[key] ?? 0) + 1;
        }
      });
    }
  }
  assert.deepEqual(
    found,
    Object.fromEntries(Object.entries(EXPECTED).map(([key, [count]]) => [key, count])),
    "an old MCP access write was added, moved or removed: classify it in EXPECTED (a 409 guard, adoption, or why it is harmless)",
  );

  for (const [key, [, handling]] of Object.entries(EXPECTED)) {
    if ("harmless" in handling || "mirror" in handling) continue;
    const [file, fn] = key.split("#") as [string, string];
    const text = texts.get(file)!;
    assert.ok(functionBody(text, handling.in ?? fn).includes(handling.guard), `${key}: ${handling.in ?? fn} must call ${handling.guard}`);
    for (const extra of handling.also ?? []) {
      assert.ok(functionBody(text, extra.in).includes(extra.guard), `${key}: ${extra.in} must contain ${extra.guard}`);
    }
  }
  for (const { file, fn, token, why } of GUARDED_ELSEWHERE) {
    assert.ok(functionBody(texts.get(file)!, fn).includes(token), `${file} ${fn} (${why}) must contain ${token}`);
  }
});
