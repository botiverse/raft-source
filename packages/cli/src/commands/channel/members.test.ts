import assert from "node:assert/strict";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { channelMembersCommand } from "./members";

function memoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
    },
  };
}

const agentContext: AgentContext = {
  agentId: "agent-1",
  serverUrl: "https://slock.example",
  serverId: "server-1",
  token: "secret-token",
  clientMode: "self-hosted-runner",
  secretSource: "profile-credential-file",
  activeCapabilities: null,
};

test("channel members command uses injected ApiClient and encodes target", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: Array<{ method: string; path: string }> = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path });
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            channel: { ref: "#proj-runtime", type: "public" },
            agents: [{ name: "HaoHao", status: "active" }],
            humans: [{ name: "xxchan", role: "owner" }],
          },
        };
      },
    }) as any,
  });

  await channelMembersCommand.handler(ctx, "#proj-runtime");

  assert.deepEqual(requests, [
    { method: "GET", path: "/internal/agent-api/channel-members?channel=%23proj-runtime" },
  ]);
  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.match(output, /## Channel Members/);
  assert.match(output, /Channel: #proj-runtime \(public\)/);
  assert.match(output, /@HaoHao/);
  assert.match(output, /@xxchan/);
});

test("channel members command maps server failures into typed CliError", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 404,
        data: null,
        error: "channel not found",
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await channelMembersCommand.handler(ctx, "#missing"); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "MEMBERS_FAILED");
      assert.equal(err.message, "channel not found");
      return true;
    },
  );
});

test("channel members command maps missing target into typed CliError", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
  });

  await assert.rejects(
    async () => { await channelMembersCommand.handler(ctx, ""); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "INVALID_ARG");
      assert.equal(err.message, "A target is required: a channel, DM, or thread.");
      return true;
    },
  );
});

test("channel members takes the target as --target too (agents reach for it by habit); both forms must agree", async () => {
  const { io } = memoryIo();
  const paths: string[] = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (_method: string, path: string): Promise<ApiResponse<unknown>> => {
        paths.push(path);
        return { ok: true, status: 200, error: null, data: { channel: { ref: "#ops", type: "public" }, agents: [], humans: [] } };
      },
    }) as any,
  });

  await channelMembersCommand.handler(ctx, undefined, { target: "#ops" });
  await channelMembersCommand.handler(ctx, "#ops", { target: "#ops" });
  assert.deepEqual(paths, [
    "/internal/agent-api/channel-members?channel=%23ops",
    "/internal/agent-api/channel-members?channel=%23ops",
  ]);
  await assert.rejects(
    async () => { await channelMembersCommand.handler(ctx, "#ops", { target: "#dev" }); },
    (error: unknown) => error instanceof CliError && error.code === "INVALID_ARG",
  );
  await assert.rejects(
    async () => { await channelMembersCommand.handler(ctx, undefined, {}); },
    (error: unknown) => error instanceof CliError && error.code === "INVALID_ARG" && /--target/.test(error.suggestedNextAction ?? ""),
  );
});

test("channel members pages a bridged channel's Slack/Feishu members: --im-query / --im-offset / --im-limit go to the Server as im_* (#85)", async () => {
  const { io, stdout } = memoryIo();
  const paths: string[] = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (_method: string, path: string): Promise<ApiResponse<unknown>> => {
        paths.push(path);
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            channel: { ref: "#ops", type: "channel" },
            agents: [],
            humans: [],
            imMembers: { provider: "feishu", state: "listed", total: 1, offset: 10, limit: 20, query: "张", members: [{ id: "0b1c2d3e-0000-4000-8000-000000000001", displayName: "张三", mention: "@张三" }] },
          },
        };
      },
    }) as any,
  });

  await channelMembersCommand.handler(ctx, "#ops", { imQuery: " 张 ", imOffset: "10", imLimit: "20" });
  assert.deepEqual(paths, ["/internal/agent-api/channel-members?channel=%23ops&im_offset=10&im_limit=20&im_query=%E5%BC%A0"]);
  assert.match(stdout.join(""), /### Feishu members\n[^\n]+\nOnly names matching your --im-query\.\n {2}- member\n {2}│ @张三\n/);
});

test("channel members refuses a bad Slack/Feishu page before asking the Server", async () => {
  const { io } = memoryIo();
  let asked = false;
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({ request: async () => { asked = true; return { ok: true, status: 200, error: null, data: {} }; } }) as any,
  });
  for (const opts of [{ imOffset: "-1" }, { imOffset: "x" }, { imLimit: "0" }, { imLimit: "201" }, { imQuery: "  " }, { imQuery: "x".repeat(81) }]) {
    await assert.rejects(
      async () => { await channelMembersCommand.handler(ctx, "#ops", opts); },
      (error: unknown) => error instanceof CliError && error.code === "INVALID_ARG",
      JSON.stringify(opts),
    );
  }
  assert.equal(asked, false);
});
