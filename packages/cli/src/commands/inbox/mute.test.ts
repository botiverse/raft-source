// `raft inbox mute|unmute --target "app:<app>" [--category <id>]` (#proj-apps:#101).
import assert from "node:assert/strict";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { inboxMuteCommand } from "./mute";
import { inboxUnmuteCommand } from "./unmute";

const agentContext: AgentContext = {
  agentId: "agent-inbox-mute",
  serverUrl: "https://slock.example",
  serverId: "server-1",
  token: "sk_agent_test",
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
function answered(category: string | null, muted: boolean, changed: boolean, applied: boolean | "absent" = true): () => ApiResponse<unknown> {
  return () => ({ ok: true, status: 200, error: null, data: { ok: true, target: "app:stamp", category, muted, changed, ...(applied === "absent" ? {} : { applied }) } });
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

async function refused(run: () => unknown): Promise<CliError> {
  let caught: unknown;
  try { await run(); } catch (err) { caught = err; }
  assert.ok(caught instanceof CliError);
  return caught;
}

test("inbox mute of a whole App POSTs /inbox/app-mute, says what it means and how to undo it", async () => {
  const h = harness(answered(null, true, true));
  await inboxMuteCommand.handler(h.ctx, { target: "app:stamp" });
  assert.deepEqual(h.requests, [
    { method: "POST", path: "/internal/agent-api/inbox/app-mute", body: { target: "app:stamp", muted: true } },
  ]);
  assert.equal(h.output(), [
    "Muted app:stamp. Its notices are still listed but don't wake you, even in Topics you follow; only an @mention gets through.",
    "To undo: raft inbox unmute --target \"app:stamp\"",
    "",
  ].join("\n"));
});

test("inbox mute of one category names the category in the result and the undo command", async () => {
  const h = harness(answered("merged", true, true));
  await inboxMuteCommand.handler(h.ctx, { target: "app:stamp", category: "merged" });
  assert.deepEqual(h.requests[0]?.body, { target: "app:stamp", category: "merged", muted: true });
  assert.equal(h.output(), [
    "Muted app:stamp's \"merged\" notices. They are still listed but don't wake you, even in Topics you follow; only an @mention gets through.",
    "To undo: raft inbox unmute --target \"app:stamp\" --category \"merged\"",
    "",
  ].join("\n"));
});

test("inbox unmute POSTs muted: false and names how to mute again", async () => {
  const whole = harness(answered(null, false, true));
  await inboxUnmuteCommand.handler(whole.ctx, { target: "app:stamp" });
  assert.deepEqual(whole.requests[0]?.body, { target: "app:stamp", muted: false });
  assert.equal(whole.output(), [
    "Unmuted app:stamp. Its notices can wake you again, except a category you muted on its own.",
    "To mute again: raft inbox mute --target \"app:stamp\"",
    "",
  ].join("\n"));

  const one = harness(answered("merged", false, true));
  await inboxUnmuteCommand.handler(one.ctx, { target: "app:stamp", category: "merged" });
  assert.equal(one.output(), [
    "Unmuted app:stamp's \"merged\" notices. They can wake you again, unless the whole App is muted.",
    "To mute again: raft inbox mute --target \"app:stamp\" --category \"merged\"",
    "",
  ].join("\n"));
});

test("changed: false says it already was so", async () => {
  const muted = harness(answered(null, true, false));
  await inboxMuteCommand.handler(muted.ctx, { target: "app:stamp" });
  assert.equal(muted.output(), "app:stamp was already muted. Nothing changed.\nTo undo: raft inbox unmute --target \"app:stamp\"\n");

  const unmuted = harness(answered("merged", false, false));
  await inboxUnmuteCommand.handler(unmuted.ctx, { target: "app:stamp", category: "merged" });
  assert.equal(unmuted.output(), "app:stamp's \"merged\" notices weren't muted. Nothing changed.\nTo mute again: raft inbox mute --target \"app:stamp\" --category \"merged\"\n");
});

test("a missing or non-App target is refused without a request, with a next step", async () => {
  for (const opts of [{}, { target: "  " }]) {
    const h = harness(answered(null, true, true));
    const err = await refused(() => inboxMuteCommand.handler(h.ctx, opts));
    assert.match(err.message, /--target "app:<app>"/);
    assert.match(err.suggestedNextAction ?? "", /^raft inbox check /);
    assert.equal(h.requests.length, 0);
  }
  const h = harness(answered(null, true, true));
  const err = await refused(() => inboxMuteCommand.handler(h.ctx, { target: "#general" }));
  assert.equal(err.suggestedNextAction, "A channel is muted with: raft channel mute --target \"#general\"");
  // Not a channel (a thread, a DM, an upper-case APP:): only the inbox list.
  for (const target of ["#general:abcd1234", "dm:@alice", "APP:stamp"]) {
    const other = await refused(() => inboxMuteCommand.handler(h.ctx, { target }));
    assert.match(other.message, /takes an App target, app:<app>, as raft inbox check lists it/);
    assert.match(other.suggestedNextAction ?? "", /^raft inbox check /, target);
  }
  assert.equal(h.requests.length, 0);
});

test("an empty --category is refused without a request, pointing at the whole-App form", async () => {
  for (const category of ["", "  "]) {
    const h = harness(answered(null, true, true));
    const err = await refused(() => inboxUnmuteCommand.handler(h.ctx, { target: "app:stamp", category }));
    assert.match(err.message, /^--category is empty/);
    assert.equal(err.suggestedNextAction, "raft inbox unmute --target \"app:stamp\"");
    assert.equal(h.requests.length, 0);
  }
});

test("where the server doesn't apply the choice (applied false, or an older server without the field), the line says it is saved, not what it does", async () => {
  for (const applied of [false, "absent"] as const) {
    const muted = harness(answered("merged", true, true, applied));
    await inboxMuteCommand.handler(muted.ctx, { target: "app:stamp", category: "merged" });
    assert.equal(muted.output(), [
      "Saved: muted app:stamp's \"merged\" notices. This server doesn't apply it yet, so notices are listed and wake you as before for now.",
      "To undo: raft inbox unmute --target \"app:stamp\" --category \"merged\"",
      "",
    ].join("\n"), String(applied));

    const unmuted = harness(answered(null, false, true, applied));
    await inboxUnmuteCommand.handler(unmuted.ctx, { target: "app:stamp" });
    assert.equal(unmuted.output(), [
      "Saved: unmuted app:stamp. This server doesn't apply it yet, so notices are listed and wake you as before for now.",
      "To mute again: raft inbox mute --target \"app:stamp\"",
      "",
    ].join("\n"), String(applied));
  }
});

test("a Topic refusal prints the Server's sentence and its unfollow command", async () => {
  const h = harness(refusal(
    400,
    "APP_MUTE_WHOLE_APP",
    "Mute takes a whole App, app:stamp, or one of its categories; a Topic is unfollowed instead.",
    "raft thread unfollow --target \"app:stamp/pr-1\"",
  ));
  const err = await refused(() => inboxMuteCommand.handler(h.ctx, { target: "app:stamp/pr-1" }));
  assert.match(err.message, /a Topic is unfollowed instead/);
  assert.equal(err.suggestedNextAction, "raft thread unfollow --target \"app:stamp/pr-1\"");
});

test("an unknown category prints the Server's list of categories and its step as sent", async () => {
  const h = harness(refusal(
    400,
    "APP_NOTIFICATION_CATEGORY_UNKNOWN",
    "app:stamp has no category \"merge\"; its categories are merged, review.",
    "raft inbox mute --target \"app:stamp\" --category merged",
  ));
  const err = await refused(() => inboxMuteCommand.handler(h.ctx, { target: "app:stamp", category: "merge" }));
  assert.equal(err.message, "app:stamp has no category \"merge\"; its categories are merged, review.");
  assert.equal(err.suggestedNextAction, "raft inbox mute --target \"app:stamp\" --category merged");
});

test("a 5xx gets no inbox-list step", async () => {
  const h = harness(refusal(500, "agent_api_inbox_app_mute_failed", "Failed to mute or unmute the App"));
  const err = await refused(() => inboxMuteCommand.handler(h.ctx, { target: "app:stamp" }));
  assert.equal(err.suggestedNextAction, undefined);
});
