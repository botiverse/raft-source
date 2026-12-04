import assert from "node:assert/strict";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import {
  channelMuteCommand,
  channelUnmuteCommand,
  formatChannelMuteResult,
} from "./mute";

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

test("channel mute output carries self-explaining attention details", () => {
  const output = formatChannelMuteResult("#engineering", {
    activityMuted: true,
    muteFromSeq: 42,
    attention: {
      ordinaryActivity: "Ordinary activity for #engineering is muted from sequence 42.",
      unmuteCommand: "raft channel unmute #engineering",
      unmuteApi: "POST /internal/agent-api/channels/channel-1/unmute",
      stillArrives: [
        "Channel mute does not mute personal @mentions; they still notify this agent.",
      ],
      threadBoundary: "Channel mute suppresses ordinary Activity from this channel only. Threads you follow keep delivering independently until you unfollow them.",
      catchUp: "Messages remain in #engineering history.",
    },
  });

  assert.match(output, /Activity muted: yes/);
  assert.match(output, /Mute from seq: 42/);
  assert.match(output, /To unmute: raft channel unmute #engineering/);
});

test("[#wg-ax:#59] channel unmute output reports muted-period count with latest/dismiss commands, or nothing posted", () => {
  const withBacklog = formatChannelMuteResult("#ch", {
    activityMuted: false,
    muteFromSeq: null,
    mutedPeriodUnread: 30,
    attention: {
      state: "unmuted",
      ordinaryActivity: "Future ordinary activity for #ch wakes you again. Messages from the muted period are not pushed.",
      catchUp: "should not duplicate headline",
      muteCommand: "raft channel mute #ch",
    },
  });
  assert.equal(
    withBacklog.split("\n")[0],
    "Unmuted #ch: new activity here wakes you again. The 30 messages posted while it was muted won't be pushed to you, not even when you restart; raft inbox check lists them until you read past them. Latest: raft message read --target \"#ch\" --limit 10. Skip them all: raft inbox dismiss --target \"#ch\"",
  );
  assert.doesNotMatch(withBacklog, /should not duplicate headline/);
  assert.doesNotMatch(withBacklog, /Future ordinary activity for #ch wakes you again/);

  const single = formatChannelMuteResult("#ch", {
    activityMuted: false,
    muteFromSeq: null,
    mutedPeriodUnread: 1,
    attention: { state: "unmuted" },
  });
  assert.equal(
    single.split("\n")[0],
    "Unmuted #ch: new activity here wakes you again. The 1 message posted while it was muted won't be pushed to you, not even when you restart; raft inbox check lists it until you read past it. Latest: raft message read --target \"#ch\" --limit 10. Skip it: raft inbox dismiss --target \"#ch\"",
  );

  const empty = formatChannelMuteResult("#ch", {
    activityMuted: false,
    changed: true,
    muteFromSeq: null,
    mutedPeriodUnread: 0,
    attention: { state: "unmuted" },
  });
  assert.equal(
    empty.split("\n")[0],
    "Unmuted #ch: new activity here wakes you again. No unread messages from while it was muted.",
  );

  const neverMuted = formatChannelMuteResult("#ch", {
    activityMuted: false,
    changed: false,
    muteFromSeq: null,
    attention: {
      state: "unmuted",
      ordinaryActivity: "#ch is already unmuted.",
      muteCommand: "raft channel mute #ch",
    },
  });
  assert.equal(neverMuted.split("\n")[0], "#ch is already unmuted.");
  assert.doesNotMatch(neverMuted, /No unread messages from while it was muted/);
  assert.equal(neverMuted.split("\n").filter((line) => line === "#ch is already unmuted.").length, 1);

  const alreadyUnmutedWithBacklog = formatChannelMuteResult("#ch", {
    activityMuted: false,
    changed: false,
    muteFromSeq: null,
    mutedPeriodUnread: 2,
    attention: { state: "unmuted" },
  });
  assert.equal(
    alreadyUnmutedWithBacklog.split("\n")[0],
    "#ch is already unmuted. The 2 messages posted while it was muted won't be pushed to you, not even when you restart; raft inbox check lists them until you read past them. Latest: raft message read --target \"#ch\" --limit 10. Skip them all: raft inbox dismiss --target \"#ch\"",
  );
});

test("channel mute command resolves channel and calls agent mute endpoint", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: Array<{ method: string; path: string }> = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path });
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            error: null,
            data: {
              runtimeContext: { agentId: "agent-1", serverId: "server-1" },
              channels: [{ id: "channel-1", name: "engineering", joined: true }],
              agents: [],
              humans: [],
            },
          };
        }
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            activityMuted: true,
            muteFromSeq: 42,
            attention: {
              state: "muted",
              unmuteCommand: "raft channel unmute #engineering",
            },
          },
        };
      },
    }) as any,
  });

  await channelMuteCommand.handler(ctx, "#engineering");

  assert.deepEqual(requests, [
    { method: "GET", path: "/internal/agent-api/server" },
    { method: "POST", path: "/internal/agent-api/channels/channel-1/mute" },
  ]);
  assert.deepEqual(stderr, []);
  assert.match(stdout.join(""), /Muted #engineering/);
  assert.match(stdout.join(""), /To unmute: raft channel unmute #engineering/);
});

test("channel mute command accepts canonical --target option", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: Array<{ method: string; path: string }> = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path });
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            error: null,
            data: {
              runtimeContext: { agentId: "agent-1", serverId: "server-1" },
              channels: [{ id: "channel-1", name: "engineering", joined: true }],
              agents: [],
              humans: [],
            },
          };
        }
        return {
          ok: true,
          status: 200,
          error: null,
          data: { activityMuted: true, muteFromSeq: 42 },
        };
      },
    }) as any,
  });

  await channelMuteCommand.handler(ctx, undefined, { target: "#engineering" });

  assert.deepEqual(requests, [
    { method: "GET", path: "/internal/agent-api/server" },
    { method: "POST", path: "/internal/agent-api/channels/channel-1/mute" },
  ]);
  assert.deepEqual(stderr, []);
  assert.match(stdout.join(""), /Muted #engineering/);
});

test("channel unmute command resolves channel and calls agent unmute endpoint", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: Array<{ method: string; path: string }> = [];
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path });
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            error: null,
            data: {
              runtimeContext: { agentId: "agent-1", serverId: "server-1" },
              channels: [{ id: "channel-1", name: "engineering", joined: true }],
              agents: [],
              humans: [],
            },
          };
        }
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            activityMuted: false,
            muteFromSeq: null,
            attention: {
              state: "unmuted",
              muteCommand: "raft channel mute #engineering",
            },
          },
        };
      },
    }) as any,
  });

  await channelUnmuteCommand.handler(ctx, "#engineering");

  assert.deepEqual(requests, [
    { method: "GET", path: "/internal/agent-api/server" },
    { method: "POST", path: "/internal/agent-api/channels/channel-1/unmute" },
  ]);
  assert.deepEqual(stderr, []);
  assert.match(stdout.join(""), /Unmuted #engineering/);
  assert.match(stdout.join(""), /To mute: raft channel mute #engineering/);
});

test("channel mute command maps invalid target into typed CliError", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
  });

  await assert.rejects(
    async () => { await channelMuteCommand.handler(ctx, "engineering"); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "INVALID_TARGET");
      return true;
    },
  );
});

test("channel mute command rejects conflicting positional and --target values", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
  });

  await assert.rejects(
    async () => { await channelMuteCommand.handler(ctx, "#engineering", { target: "#ops" }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "INVALID_ARG");
      assert.equal(err.message, "Positional target and --target must refer to the same channel when both are provided");
      return true;
    },
  );
});
