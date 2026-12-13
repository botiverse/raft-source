// The continuation pilot for `raft artifact push` (the Server's
// continuations_pilot_v0 flag and a Claude runtime, the same gate as `raft
// message send`), through the real `raft` program against a fake Server that
// keeps a read position per reader, as the Server does: a 409 UNSEEN_CHANGES
// moves it over the comments it shows, and a SETTLED hold is told once. Off,
// the hold is today's text; on, it asks: don't push (a) or push as is (c),
// and "as is" is the same change set again, checked against the directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { parseContinuationId } from "@botiverse/raft-shared/src/continuations/index";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import { CliExit } from "../../core/errors";
import { buildRaftProgram } from "../../program";
import { createCliContinuationStore } from "../../state/continuationStore";
import { writeDirState } from "./_dir";

const T0 = Date.UTC(2026, 10, 27, 10, 0);
const PROGRAM = { name: "raft", version: "1.0.0" };
const BASE = "/internal/agent-api/artifacts";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** A file's content: it may reach the Server, never the continuation's record. */
const MINE = "<h1>PRIVATE-FILE-CONTENT</h1>";

let root = "";
let dir = "";
let agents = 0;
let agentId = "";
let now = T0;
const savedEnv = { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-push-continuation-"));
  process.env.SLOCK_CLI_STATE_DIR = path.join(root, "state");
  process.env.RAFT_HOME = path.join(root, "home");
  agentId = `agent-push-continuation-${++agents}`;
  now = T0;
  // A pulled directory at v12, index.html changed.
  dir = path.join(root, "proto");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>v12</h1>");
  fs.writeFileSync(path.join(dir, "tech.html"), "tech v12");
  writeDirState(dir, { artifact: "pt_abc", title: "Proto", version: 12, files: { "index.html": sha("<h1>v12</h1>"), "tech.html": sha("tech v12") } });
  fs.writeFileSync(path.join(dir, "index.html"), MINE);
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const agentContext = (): AgentContext => ({
  agentId,
  serverUrl: "http://stub.local",
  serverId: "server-pilot",
  token: "secret-token",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
});

type PilotFlag = "on" | "off" | "older-server";
const remy = { type: "agent", name: "Remy" };
const summary = { id: "pt_abc", url: "https://app.raft.build/artifacts/pt_abc", title: "Proto", description: null, kind: "html", home: { kind: "server" }, currentVersion: 12, author: remy, createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };

/**
 * An Artifacts Server for pt_abc: others' comments by position, this agent's
 * read position, and a settle it is told of once. A push is held while a
 * comment is past the read position (the hold moves it over the comments it
 * shows in full; `unread` leaves some unseen), then while a settle it was not
 * told of stands; otherwise it makes v13 (an identical request again: the
 * same version, replayed).
 */
function fakeServer(pilot: PilotFlag = "on") {
  const server = {
    pilot,
    comments: [] as Array<{ position: number; id: string; excerpt: string }>,
    readPosition: 0,
    /** Of the comments a hold shows, how many it leaves unseen (not shown in full). */
    unread: 0,
    settled: null as null | { told: boolean },
    pushes: [] as unknown[],
    made: null as null | string,
    contextReads: 0,
    request: async (method: string, requestPath: string, body?: unknown): Promise<ApiResponse<unknown>> => {
      if (requestPath === "/internal/agent-api/context") {
        server.contextReads += 1;
        return ok({
          agent: { id: agentId, name: "pilot", displayName: "Pilot", description: null, runtime: "claude", external: false },
          server: { id: "server-pilot", slug: "pilot", name: "Pilot" },
          credential: { capabilities: ["read", "send"] },
          prompt: null,
          ...(server.pilot === "older-server" ? {} : { features: { reminderApp: false, vaultApp: false, enabledApps: [], ...(server.pilot === "on" ? { continuationsPilot: true } : {}) } }),
        });
      }
      if (method === "POST" && requestPath === `${BASE}/push`) {
        server.pushes.push(body);
        const after = server.readPosition;
        const theirs = server.comments.filter((comment) => comment.position > after);
        if (theirs.length > 0) {
          const shownInFull = theirs.slice(0, theirs.length - server.unread);
          if (shownInFull.length > 0) server.readPosition = shownInFull[shownInFull.length - 1]!.position;
          return refused(409, "UNSEEN_CHANGES", {
            unseen: {
              comments: theirs.map((comment) => ({ id: comment.id, author: { type: "user", name: "ana" }, version: 12, path: "index.html", createdAt: "2026-11-27T09:00:00.000Z", excerpt: comment.excerpt, truncated: false, bodyChars: comment.excerpt.length })),
              commentCount: theirs.length,
              commentsCursor: null,
              unread: server.unread,
            },
            seenFrom: after,
            seen: server.readPosition,
          });
        }
        if (server.settled && !server.settled.told) {
          server.settled.told = true;
          return refused(409, "SETTLED", { title: "Proto", settled: { by: { type: "user", name: "Ana" }, at: "2026-11-20T00:00:00.000Z", version: 12 }, next: 13 });
        }
        const key = JSON.stringify(body);
        const replayed = server.made === key;
        server.made = key;
        return ok({ artifact: { ...summary, currentVersion: 13 }, version: { number: 13, filesFromYou: ["index.html"], deleted: [], base: 12, previous: 12, merged: [] }, unseen: { otherComments: 0 }, notified: [], replayed, unchanged: false });
      }
      throw new Error(`not stubbed: ${method} ${requestPath}`);
    },
  };
  return server;
}
type Server = ReturnType<typeof fakeServer>;

function ok(data: unknown): ApiResponse<unknown> {
  return { ok: true, status: 200, error: null, errorCode: null, data };
}

function refused(status: number, code: string, details: unknown): ApiResponse<unknown> {
  return { ok: false, status, error: "refused", errorCode: code, data: null, errorBody: { error: "refused", code, details } } as ApiResponse<unknown>;
}

interface Run {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runRaft(argv: string[], server: Server, options: { runtime?: string } = {}): Promise<Run> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = buildRaftProgram({
    io: {
      stdin: Readable.from([]),
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
    env: {
      SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR,
      RAFT_HOME: process.env.RAFT_HOME,
      RAFT_CURRENT_RUNTIME: options.runtime ?? "claude",
    },
    now: () => now,
    loadAgentContext: agentContext,
    createApiClient: () => ({
      request: server.request,
      requestRawBody: async () => ({ ok: true, status: 204, data: null, error: null, errorCode: null }),
      requestBinary: async () => { throw new Error("not stubbed: binary"); },
    }) as never,
    continuations: { program: PROGRAM, now: () => now, stdinWindowMs: 50 },
  });
  let exitCode = 0;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    exitCode = error.exitCode;
  }
  return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode };
}

const PUSH = () => ["artifact", "push", dir];
const cont = (server: Server, id: string, choice: string) => runRaft(["__continue", id, choice], server);

function continuationIdOf(run: Run): string {
  assert.equal(run.exitCode, 10, run.stderr || run.stdout);
  const id = /\(continuation ([0-9a-z]{10}), expires at/.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  return id;
}

async function recordOf(raw: string) {
  const id = parseContinuationId(raw);
  assert.ok(id, raw);
  const record = await createCliContinuationStore(agentId, { SLOCK_CLI_STATE_DIR: process.env.SLOCK_CLI_STATE_DIR, RAFT_HOME: process.env.RAFT_HOME }).get(id);
  assert.ok(record, `no record ${id}`);
  return record;
}

const baseOf = () => JSON.parse(fs.readFileSync(path.join(dir, ".raft-artifact.json"), "utf8")).version as number;

test("pilot off, an older Server, another runtime: a held push is today's text, and nothing asks", async () => {
  const off = fakeServer("off");
  off.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
  const today = await runRaft(PUSH(), off);
  assert.equal(today.exitCode, 1);
  assert.ok(today.stderr.startsWith("Error: Held — not pushed. Since you last looked, others commented on what you're changing (1 comment):\n"), today.stderr);
  assert.match(today.stderr, /run the same command again: it goes through now/);
  assert.equal(off.contextReads, 1, "read once, when the push was held");

  for (const [label, server, runtime] of [["older-server", fakeServer("older-server"), "claude"], ["codex", fakeServer("on"), "codex"]] as const) {
    server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
    const run = await runRaft(PUSH(), server, { runtime });
    assert.deepEqual(run, today, `${label}: today's text`);
  }
});

test("on: UNSEEN_CHANGES asks (exit 10) with the hold's comments; c pushes the same request (no `seen`) and prints today's output; the record keeps no file contents", async () => {
  const server = fakeServer();
  server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
  const run = await runRaft(PUSH(), server);
  const id = continuationIdOf(run);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, [
    "Held — not pushed. Since you last looked, others commented on what you're changing (1 comment):",
    "  - [comment=c_5 version=12 path=index.html time=2026-11-27 09:00:00Z] @ana: keep the old header",
    "  To list again the comments this marked seen: raft artifact comments pt_abc --held 0..5",
    `Answer with one of these (continuation ${id}, expires at 10:10 UTC):`,
    "  a) Don't push",
    `     cont ${id} a`,
    "  c) Push as is",
    `     cont ${id} c`,
    // The reaction that fits neither option (change the files, push again) is named: leave the question.
    "To change your files first, don't answer: nothing was pushed, and your next `raft artifact push` starts fresh.",
    "",
  ].join("\n"));
  assert.equal(server.pushes.length, 1);
  assert.equal(baseOf(), 12);
  const record = await recordOf(id);
  assert.ok(!JSON.stringify(record).includes("PRIVATE-FILE-CONTENT"), "the record keeps paths and sha256, never contents");
  assert.deepEqual((record.args as { files: unknown }).files, [{ path: "index.html", sha256: sha(MINE) }]);

  const done = await cont(server, id, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.ok(done.stdout.startsWith("Pushed v13 of pt_abc: changed index.html.\n  │ Proto\n"), done.stdout);
  assert.equal(server.pushes.length, 2);
  assert.deepEqual(server.pushes[1], server.pushes[0], "the identical request");
  assert.ok(!("seen" in (server.pushes[1] as object)), "no `seen`: the Server's read position is the gate");
  assert.equal(baseOf(), 13, "the directory follows the new version");

  // The same answer again: the journaled result, nothing pushed again.
  const again = await cont(server, id, "c");
  assert.equal(again.stdout, done.stdout);
  assert.equal(server.pushes.length, 2);
});

test("on: a comment that arrives after the question holds \"push as is\" again (fresh#2): it does not skip it", async () => {
  const server = fakeServer();
  server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
  const id = continuationIdOf(await runRaft(PUSH(), server));
  // While the question waits, someone comments again.
  server.comments.push({ position: 6, id: "c_6", excerpt: "and make it blue" });

  const held = await cont(server, id, "c");
  const again = continuationIdOf(held);
  assert.ok(held.stdout.includes("  - [comment=c_6 version=12 path=index.html time=2026-11-27 09:00:00Z] @ana: and make it blue\n"), held.stdout);
  assert.ok(!held.stdout.includes("keep the old header"), "only the new one: the first was marked seen when it was shown");
  assert.equal(server.pushes.length, 2);
  assert.equal(baseOf(), 12, "not pushed");
  const record = await recordOf(again);
  assert.ok(JSON.stringify(record.pending).includes("fresh#2"), "the second question of the same chain");

  const done = await cont(server, again, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.ok(done.stdout.startsWith("Pushed v13 of pt_abc: changed index.html.\n  │ Proto\n"), done.stdout);
  assert.equal(server.pushes.length, 3);
});

test("on: a settle that lands after the question holds it again with SETTLED (fresh#2); c then pushes", async () => {
  const server = fakeServer();
  server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
  const id = continuationIdOf(await runRaft(PUSH(), server));
  server.settled = { told: false };

  const held = await cont(server, id, "c");
  const again = continuationIdOf(held);
  assert.ok(held.stdout.startsWith('Held — not pushed. "Proto" was settled by @Ana on 2026-11-20 at v12. Pushing makes v13 and takes it back to Working.\n'), held.stdout);
  assert.ok(held.stdout.includes("  c) Push as is\n"), held.stdout);
  const done = await cont(server, again, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.equal(baseOf(), 13);
});

test("on: SETTLED alone asks; a pushes nothing", async () => {
  const server = fakeServer();
  server.settled = { told: false };
  const run = await runRaft(PUSH(), server);
  const id = continuationIdOf(run);
  assert.ok(run.stdout.startsWith('Held — not pushed. "Proto" was settled by @Ana on 2026-11-20 at v12. Pushing makes v13 and takes it back to Working.\nAnswer with one of these'), run.stdout);
  assert.ok(run.stdout.endsWith("\nTo change your files first, don't answer: nothing was pushed, and your next `raft artifact push` starts fresh.\n"), run.stdout);
  const none = await cont(server, id, "a");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, "Not pushed: the artifact is unchanged.\n");
  assert.equal(server.pushes.length, 1);
  assert.equal(baseOf(), 12);
});

test("on: comments left unseen (not all shown in full) keep today's text: no question", async () => {
  const server = fakeServer();
  server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" }, { position: 6, id: "c_6", excerpt: "long one" });
  server.unread = 1;
  const run = await runRaft(PUSH(), server);
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /1 of these comments stays unseen/);
  assert.ok(!run.stdout.includes("continuation"), run.stdout);
});

test("on: the change set is checked on c: a file changed, added or removed after the question stops the push and names it", async () => {
  const cases: Array<[string, () => void, string]> = [
    ["changed", () => fs.writeFileSync(path.join(dir, "index.html"), "<h1>edited again</h1>"), "index.html"],
    ["added", () => fs.writeFileSync(path.join(dir, "new.html"), "new"), "new.html"],
    ["removed (back to the base: no longer in the push)", () => fs.writeFileSync(path.join(dir, "index.html"), "<h1>v12</h1>"), "index.html"],
    ["another change to a file the push didn't send", () => fs.writeFileSync(path.join(dir, "tech.html"), "tech mine"), "tech.html"],
    ["the base moved", () => writeDirState(dir, { artifact: "pt_abc", title: "Proto", version: 14, files: { "index.html": sha("<h1>v12</h1>"), "tech.html": sha("tech v12") } }), ".raft-artifact.json"],
  ];
  for (const [label, change, file] of cases) {
    fs.writeFileSync(path.join(dir, "index.html"), MINE);
    fs.writeFileSync(path.join(dir, "tech.html"), "tech v12");
    fs.rmSync(path.join(dir, "new.html"), { force: true });
    writeDirState(dir, { artifact: "pt_abc", title: "Proto", version: 12, files: { "index.html": sha("<h1>v12</h1>"), "tech.html": sha("tech v12") } });
    const server = fakeServer();
    server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
    const id = continuationIdOf(await runRaft(PUSH(), server));
    change();
    const stopped = await cont(server, id, "c");
    assert.equal(stopped.exitCode, 1, `${label}: exits 1`);
    assert.equal(stopped.stderr, `Error: Not pushed: ${file} changed after the question. Run raft artifact push again.\n`, label);
    assert.equal(server.pushes.length, 1, `${label}: nothing pushed again`);
  }
});

test("on: a new artifact with no page asks instead of holding once; a prints the attachment commands; c pushes it; the ledger keeps no hold", async () => {
  const report = path.join(root, "report");
  fs.mkdirSync(report);
  fs.writeFileSync(path.join(report, "report.pdf"), "%PDF-1.4");
  const argv = ["artifact", "push", report, "--target", "#proj-workspace", "--title", "Report"];
  const server = fakeServer();
  const run = await runRaft(argv, server);
  const id = continuationIdOf(run);
  assert.equal(run.stdout, [
    "Held — not pushed. Send report.pdf as an attachment instead. An artifact keeps versions, takes comments and holds several files together, and it costs more to make and to keep up; a finished file that won't be revised needs none of that.",
    // The attachment commands the question tells the agent to run are in the ask, not only after answer a.
    "  Upload it:",
    `    raft attachment upload --path ${report}/report.pdf --target "#proj-workspace"`,
    '  then send your message with the id it prints: raft message send --target "#proj-workspace" --attachment-id <id>',
    `Answer with one of these (continuation ${id}, expires at 10:10 UTC):`,
    "  a) Don't push",
    `     cont ${id} a`,
    "  c) Push it anyway",
    `     cont ${id} c`,
    "If you run those instead, this question needs no answer: nothing was pushed.",
    "",
  ].join("\n"));
  assert.equal(server.pushes.length, 0, "nothing sent before the question");

  const none = await cont(server, id, "a");
  assert.equal(none.exitCode, 0, none.stderr);
  assert.equal(none.stdout, [
    "Not pushed: the artifact is unchanged. Instead:",
    "Upload it:",
    `  raft attachment upload --path ${report}/report.pdf --target "#proj-workspace"`,
    'then send your message with the id it prints: raft message send --target "#proj-workspace" --attachment-id <id>',
    "",
  ].join("\n"));
  assert.equal(server.pushes.length, 0);

  // The same push again asks again: the answer, not the ledger, was the confirmation.
  const asked = continuationIdOf(await runRaft(argv, server));
  const done = await cont(server, asked, "c");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.ok(done.stdout.startsWith("Pushed v13 of pt_abc: changed index.html.\n  │ Proto\n"), done.stdout);
  assert.equal(server.pushes.length, 1);
  assert.equal((server.pushes[0] as { target?: string }).target, "#proj-workspace");
  assert.ok(fs.existsSync(path.join(report, ".raft-artifact.json")), "the directory now holds the artifact");
});

test("on: a new artifact with no page whose file changed after the question is not pushed", async () => {
  const report = path.join(root, "report");
  fs.mkdirSync(report);
  fs.writeFileSync(path.join(report, "report.pdf"), "%PDF-1.4");
  const server = fakeServer();
  const id = continuationIdOf(await runRaft(["artifact", "push", report, "--target", "#proj-workspace", "--title", "Report"], server));
  fs.writeFileSync(path.join(report, "notes.txt"), "added");
  const stopped = await cont(server, id, "c");
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.stderr, "Error: Not pushed: notes.txt changed after the question. Run raft artifact push again.\n");
  assert.equal(server.pushes.length, 0);
});

test("past its deadline: nothing was pushed, so EXPIRED gives the command to run again", async () => {
  const server = fakeServer();
  server.comments.push({ position: 5, id: "c_5", excerpt: "keep the old header" });
  const id = continuationIdOf(await runRaft([...PUSH(), "--note", "new header"], server));
  now += 11 * 60 * 1000;
  const late = await cont(server, id, "c");
  assert.equal(late.exitCode, 1);
  assert.ok(late.stderr.includes(`raft artifact push '${dir}' --note 'new header'`) || late.stderr.includes(`raft artifact push ${dir} --note 'new header'`), late.stderr);
  assert.equal(server.pushes.length, 1);
});
