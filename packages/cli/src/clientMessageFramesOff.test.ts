// A CLI built with the frames writing off declares no message-frames: the
// token is derived from the writers' switch (messageFramesClientCapabilities),
// so a build never asks the Server for a writing it does not print. The
// switch-on case is client.test.ts. A text the CLI composes itself from a
// response (`raft task view`) is printed in the writing it declared: here,
// the writing from before the frames.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

vi.mock("../../shared/src/agentText/attachedFrames", async (original) => ({
  ...(await original() as Record<string, unknown>),
  RAFT_MESSAGE_FRAMES_WRITING: false,
}));

import { hasMessageFramesCapability, RAFT_CLIENT_CAPABILITIES_HEADER, RESOLVE_BODY_PAGES_CAPABILITY } from "@botiverse/raft-shared";
import type { AgentContext } from "./auth/env";
import { ApiClient, cliDeclaresMessageFrames, globalFetchJsonTransport, setJsonTransportForTests, type ApiResponse } from "./client";
import { taskViewCommand } from "./commands/task/view";
import { createCommandContext } from "./core/context";

let previousJsonTransport: ReturnType<typeof setJsonTransportForTests>;
beforeEach(() => { previousJsonTransport = setJsonTransportForTests(globalFetchJsonTransport); });
afterEach(() => { setJsonTransportForTests(previousJsonTransport); });

const ctx: AgentContext = {
  agentId: "agent-1",
  serverUrl: "http://localhost:9999",
  serverId: "server-1",
  token: "token-1",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

test("with the frames writing off, the CLI declares no message-frames on JSON or multipart requests, and keeps its other tokens", async () => {
  const original = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const client = new ApiClient(ctx);
    await client.request("GET", "/internal/agent-api/history?channel=%23general");
    const form = new FormData();
    form.append("channelId", "channel-1");
    await client.requestMultipart("POST", "/internal/agent-api/upload", form);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const declared = new Headers(call.headers).get(RAFT_CLIENT_CAPABILITIES_HEADER);
    assert.equal(hasMessageFramesCapability(declared), false, String(declared));
    assert.doesNotMatch(String(declared), /message-frames/);
    assert.ok(declared?.split(",").includes(RESOLVE_BODY_PAGES_CAPABILITY), String(declared));
  }
});

test("with the frames writing off, raft task view prints the writing the CLI declared: no frames=1 on a discussion row, a system row's parts not printed", async () => {
  assert.equal(cliDeclaresMessageFrames(), false);
  const stdout: string[] = [];
  const view = {
    taskRef: "#proj:#7",
    task: { taskNumber: 7, status: "todo", title: "Homepage hero", createdByName: "rc", createdByHandle: "rc" },
    following: false,
    conversation: { exists: true, replyCount: 2 },
    sourceMessage: null,
    recentMessages: [
      { seq: 11, message_id: "ab111111-0000-4000-8000-000000000000", timestamp: "2026-10-20T01:01:00.000Z", sender_type: "agent", sender_name: "cody", content: "draft is up" },
      {
        seq: 12, message_id: "ab222222-0000-4000-8000-000000000000", timestamp: "2026-10-20T01:02:00.000Z", sender_type: "system", sender_name: "system",
        content: "@rc renamed it \"Hero\"\nOpen tasks: 2",
        system_parts: [{ kind: "raft", text: "@rc renamed it \"" }, { kind: "quoted", key: "title", text: "Hero" }, { kind: "raft", text: "\"" }, { kind: "raft", text: "\nOpen tasks: 2", line: true }],
      },
    ],
    hasOlder: false,
  };
  const command = createCommandContext({
    io: { stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } }, stderr: { write: () => true } },
    loadAgentContext: () => ctx,
    createApiClient: () => ({ request: async (): Promise<ApiResponse<unknown>> => ({ ok: true, status: 200, error: null, data: view }) }) as never,
  });
  await taskViewCommand.handler(command, "#proj:#7", {});
  const out = stdout.join("");
  assert.ok(out.includes([
    "Discussion (latest 2, oldest first):",
    "- [msg=ab111111 seq=11 time=2026-10-20 01:01:00Z type=agent] @cody: draft is up",
    '- [msg=ab222222 seq=12 time=2026-10-20 01:02:00Z type=system] @system: @rc renamed it "Hero"',
    "  │ Open tasks: 2",
    "",
    "Next:",
  ].join("\n")), out);
  assert.doesNotMatch(out, /frames=1|↳|\[raft /);
  // The task's own lines are in that writing too.
  assert.match(out, /^Current title: Homepage hero$/m);
});
