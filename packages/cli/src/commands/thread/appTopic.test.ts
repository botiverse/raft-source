// `raft thread follow|unfollow --target "app:<app>/<ref>"`: an App Topic is
// followed through POST /inbox/app-follow, not the thread routes (#proj-apps:#101).
import assert from "node:assert/strict";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { threadFollowCommand } from "./follow";
import { threadUnfollowCommand } from "./unfollow";

const agentContext: AgentContext = {
  agentId: "agent-1",
  serverUrl: "https://slock.example",
  serverId: "server-1",
  token: "secret-token",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

function harness(respond: () => ApiResponse<unknown>) {
  const stdout: string[] = [];
  const io: CliIo = {
    stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
    stderr: { write: () => true },
  };
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string, body?: unknown): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path, body });
        return respond();
      },
    }) as any,
  });
  return { ctx, requests, output: () => stdout.join("") };
}

/** `applied: "absent"` is an older Server's answer, without the field. */
function answered(target: string, following: boolean, changed: boolean, applied: boolean | "absent" = true): () => ApiResponse<unknown> {
  return () => ({ ok: true, status: 200, error: null, data: { ok: true, target, following, changed, ...(applied === "absent" ? {} : { applied }) } });
}

function refusal(status: number, errorCode: string, error: string, suggestedNextAction: string | null = null): () => ApiResponse<unknown> {
  return () => ({
    ok: false,
    status,
    error,
    errorCode,
    suggestedNextAction,
    data: null,
    errorBody: { error, code: errorCode, ...(suggestedNextAction ? { suggestedNextAction } : {}) },
  });
}

test("thread unfollow of an App Topic POSTs /inbox/app-follow and names how to follow it again", async () => {
  const h = harness(answered("app:stamp/pr-1", false, true));
  await threadUnfollowCommand.handler(h.ctx, { target: "app:stamp/pr-1" });
  assert.deepEqual(h.requests, [
    { method: "POST", path: "/internal/agent-api/inbox/app-follow", body: { target: "app:stamp/pr-1", following: false } },
  ]);
  assert.equal(h.output(), [
    "Unfollowed app:stamp/pr-1. It won't be listed any more; an @mention, review request or assignment from the App follows it again.",
    "To follow it again: raft thread follow --target \"app:stamp/pr-1\"",
    "",
  ].join("\n"));
});

test("thread follow of an App Topic POSTs /inbox/app-follow and names how to stop", async () => {
  const h = harness(answered("app:stamp/pr-1", true, true));
  await threadFollowCommand.handler(h.ctx, { target: "app:stamp/pr-1" });
  assert.deepEqual(h.requests, [
    { method: "POST", path: "/internal/agent-api/inbox/app-follow", body: { target: "app:stamp/pr-1", following: true } },
  ]);
  assert.equal(h.output(), [
    "Following app:stamp/pr-1. Its new notices can wake you, unless you muted the App or their category.",
    "To stop: raft thread unfollow --target \"app:stamp/pr-1\"",
    "",
  ].join("\n"));
});

test("an App Topic that already was so says nothing changed, with the reverse command", async () => {
  const unfollow = harness(answered("app:stamp/pr-1", false, false));
  await threadUnfollowCommand.handler(unfollow.ctx, { target: "app:stamp/pr-1" });
  assert.equal(unfollow.output(), "Already not following app:stamp/pr-1. Nothing changed.\nTo follow it again: raft thread follow --target \"app:stamp/pr-1\"\n");

  const follow = harness(answered("app:stamp/pr-1", true, false));
  await threadFollowCommand.handler(follow.ctx, { target: "app:stamp/pr-1" });
  assert.equal(follow.output(), "Already following app:stamp/pr-1. Nothing changed.\nTo stop: raft thread unfollow --target \"app:stamp/pr-1\"\n");
});

test("a bare app:<app> refusal prints the Server's sentence and its mute command", async () => {
  const h = harness(refusal(
    400,
    "APP_TOPIC_REQUIRED",
    "app:stamp is the App's catch-all item, not a Topic: only app:stamp/<ref> can be followed or unfollowed. To stop it waking you, mute the App.",
    "raft inbox mute --target \"app:stamp\"",
  ));
  await assert.rejects(
    async () => { await threadUnfollowCommand.handler(h.ctx, { target: "app:stamp" }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.match(err.message, /catch-all item, not a Topic/);
      assert.equal(err.suggestedNextAction, "raft inbox mute --target \"app:stamp\"");
      return true;
    },
  );
});

test("where the server doesn't apply the choice (applied false, or an older server without the field), the line says it is saved, not what it does", async () => {
  for (const applied of [false, "absent"] as const) {
    const unfollow = harness(answered("app:stamp/pr-1", false, true, applied));
    await threadUnfollowCommand.handler(unfollow.ctx, { target: "app:stamp/pr-1" });
    assert.equal(unfollow.output(), [
      "Saved: unfollowed app:stamp/pr-1. This server doesn't apply it yet, so notices are listed and wake you as before for now.",
      "To follow it again: raft thread follow --target \"app:stamp/pr-1\"",
      "",
    ].join("\n"), String(applied));

    const follow = harness(answered("app:stamp/pr-1", true, false, applied));
    await threadFollowCommand.handler(follow.ctx, { target: "app:stamp/pr-1" });
    assert.equal(follow.output(), [
      "Already following app:stamp/pr-1. Nothing changed. This server doesn't apply it yet, so notices are listed and wake you as before for now.",
      "To stop: raft thread unfollow --target \"app:stamp/pr-1\"",
      "",
    ].join("\n"), String(applied));
  }
});

test("only a lower-case app: target is an App Topic, as the server reads it", async () => {
  const h = harness(answered("app:stamp/pr-1", true, true));
  await assert.rejects(async () => { await threadFollowCommand.handler(h.ctx, { target: "APP:stamp/pr-1" }); }, (err: unknown) => err instanceof CliError && err.code === "INVALID_TARGET");
  assert.deepEqual(h.requests, []);
});

test("an App Topic with no notices prints the server's step as sent", async () => {
  const h = harness(refusal(404, "NOT_FOUND", "This agent has no notices about app:stamp/pr-9.", "raft inbox check"));
  await assert.rejects(
    async () => { await threadFollowCommand.handler(h.ctx, { target: "app:stamp/pr-9" }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "NOT_FOUND");
      assert.equal(err.suggestedNextAction, "raft inbox check");
      return true;
    },
  );
});

test("a refusal from an older server without a step gets the generic one, the inbox list", async () => {
  const h = harness(refusal(404, "NOT_FOUND", "This agent has no notices about app:stamp/pr-9."));
  await assert.rejects(
    async () => { await threadFollowCommand.handler(h.ctx, { target: "app:stamp/pr-9" }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "NOT_FOUND");
      assert.equal(err.message, "This agent has no notices about app:stamp/pr-9.");
      assert.match(err.suggestedNextAction ?? "", /^raft inbox check /);
      return true;
    },
  );
});

test("--reason on an App Topic is refused before any request: there is no thread to post it in", async () => {
  const h = harness(answered("app:stamp/pr-1", false, true));
  await assert.rejects(
    async () => { await threadUnfollowCommand.handler(h.ctx, { target: "app:stamp/pr-1", reason: "done here" }); },
    (err: unknown) => err instanceof CliError
      && /--reason is for a thread/.test(err.message)
      && err.suggestedNextAction === 'Leave --reason out: raft thread unfollow --target "app:stamp/pr-1"',
  );
  assert.deepEqual(h.requests, []);
});
