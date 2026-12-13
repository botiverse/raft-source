import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { buildResolvePath, messageResolveCommand } from "./resolve";
import { getConsumedExactSeqs, getConsumedSeq } from "./_consumedSeqState";

process.env.RAFT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "raft-cli-resolve-test-home-"));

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

test("buildResolvePath: encodes message id on the id-less surface", () => {
  assert.equal(
    buildResolvePath("msg/with spaces"),
    "/internal/agent-api/messages/msg%2Fwith%20spaces/resolve",
  );
});

test("message resolve command prints a canonical citation row", async () => {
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
            message: {
              message_id: "abcd1234-0000-0000-0000-000000000000",
              channel_type: "channel",
              channel_name: "proj-runtime",
              timestamp: "2026-05-28T00:00:00.000Z",
              sender_type: "human",
              sender_name: "xxchan",
              sender_description: "我是谁",
              content: "review this",
            },
            // The Server answers a CLI that declares message-frames with the writing it measured in.
            measured_writing: "frames",
          },
        };
      },
    }) as any,
  });

  await messageResolveCommand.handler(ctx, " abcd1234 ");

  assert.deepEqual(requests, [
    {
      method: "GET",
      // `from=0`: this CLI pages a long body (the Server notes the rest in it for one that doesn't).
      path: "/internal/agent-api/messages/abcd1234/resolve?from=0",
    },
  ]);
  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.equal(output, "[target=#proj-runtime msg=abcd1234 time=2026-05-28 00:00:00Z type=human frames=1] @xxchan: review this\n[raft about who=@xxchan by=self]\n│ 我是谁\n");
});

test("message resolve against a Server that names no writing (an older or rolled-back one) prints the writing from before", async () => {
  const { io, stdout } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: true,
        status: 200,
        error: null,
        data: {
          message: {
            message_id: "abcd9999-0000-0000-0000-000000000000",
            channel_type: "channel",
            channel_name: "proj-runtime",
            timestamp: "2026-05-28T00:00:00.000Z",
            sender_type: "human",
            sender_name: "xxchan",
            sender_description: "Maintainer",
            content: "review this",
          },
          body_page: { from: 0, next: null, total_bytes: 11 },
        },
      }),
    }) as any,
  });
  await messageResolveCommand.handler(ctx, "abcd9999");
  assert.equal(stdout.join(""), "[target=#proj-runtime msg=abcd9999 time=2026-05-28 00:00:00Z type=human] @xxchan — Maintainer: review this\n");
});

test("message resolve records the printed message as seen by its exact seq, never a boundary; --forwarded records nothing", async () => {
  const resolveWith = async (seq: number, opts: { forwarded?: string } = {}) => {
    const { io } = memoryIo();
    const ctx = createCommandContext({
      io,
      loadAgentContext: () => ({ ...agentContext, agentId: "agent-resolve-ledger" }),
      createApiClient: () => ({
        request: async (): Promise<ApiResponse<unknown>> => ({
          ok: true,
          status: 200,
          error: null,
          data: {
            message: { message_id: `abcd${seq}-0000-0000-0000-000000000000`, seq, channel_type: "channel", channel_name: "proj-ledger", timestamp: "2026-05-28T00:00:00.000Z", sender_type: "human", sender_name: "xxchan", content: "whole" },
            ...(opts.forwarded && { forwarded: { number: 1, total: 1, content: "one forwarded" } }),
          },
        }),
      }) as any,
    });
    await messageResolveCommand.handler(ctx, `abcd${seq}`, opts);
  };
  await resolveWith(42);
  await resolveWith(43, { forwarded: "1" });
  assert.deepEqual(getConsumedExactSeqs("agent-resolve-ledger", "#proj-ledger"), [42]);
  assert.equal(getConsumedSeq("agent-resolve-ledger", "#proj-ledger"), undefined);
});

test("message resolve --from pages a long body: the rest is named on the last line, and only the page that reaches the end is recorded as seen", async () => {
  const paths: string[] = [];
  const pageOf = (from: number) => {
    const { io, stdout } = memoryIo();
    const ctx = createCommandContext({
      io,
      loadAgentContext: () => ({ ...agentContext, agentId: "agent-resolve-pages" }),
      createApiClient: () => ({
        request: async (_method: string, path: string): Promise<ApiResponse<unknown>> => {
          paths.push(path);
          return {
            ok: true,
            status: 200,
            error: null,
            data: {
              message: { message_id: "abcd0001-0000-0000-0000-000000000000", seq: 61, channel_type: "channel", channel_name: "proj-pages", timestamp: "2026-05-28T00:00:00.000Z", sender_type: "human", sender_name: "xxchan", content: from === 0 ? "first part" : "last part" },
              body_page: { from, next: from === 0 ? 15_812 : null, total_bytes: 20_000 },
            },
          };
        },
      }) as any,
    });
    return { run: () => messageResolveCommand.handler(ctx, "abcd0001", from === 0 ? {} : { from: String(from) }), stdout };
  };
  const first = pageOf(0);
  await first.run();
  const firstLines = first.stdout.join("").trimEnd().split("\n");
  assert.equal(firstLines.at(-1), "Message continues. Rest: raft message resolve abcd0001-0000-0000-0000-000000000000 --from 15812");
  assert.doesNotMatch(first.stdout.join(""), /Code:/);
  assert.deepEqual(getConsumedExactSeqs("agent-resolve-pages", "#proj-pages"), [], "not all of it was printed: not seen yet");

  const last = pageOf(15_812);
  await last.run();
  assert.doesNotMatch(last.stdout.join(""), /Message continues/);
  assert.deepEqual(getConsumedExactSeqs("agent-resolve-pages", "#proj-pages"), [61]);
  assert.deepEqual(paths, ["/internal/agent-api/messages/abcd0001/resolve?from=0", "/internal/agent-api/messages/abcd0001/resolve?from=15812"]);
});

test("message resolve prints the server-projected forwarded snapshot verbatim", async () => {
  const { io, stdout, stderr } = memoryIo();
  const projectedContent = [
    "Forwarded 1 message",
    "",
    "Forwarded content snapshot:",
    "",
    "Forwarded message 1:",
    "From: @alice",
    "Source: Private source",
    "",
    "decision context survives durable resolve",
  ].join("\n");
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: true,
        status: 200,
        error: null,
        data: {
          message: {
            message_id: "facefeed-0000-0000-0000-000000000000",
            channel_type: "channel",
            channel_name: "proj-dx",
            timestamp: "2026-05-28T00:00:02.000Z",
            sender_type: "human",
            sender_name: "cindyz",
            content: projectedContent,
          },
        },
      }),
    }) as any,
  });

  await messageResolveCommand.handler(ctx, "facefeed");

  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.match(output, /@cindyz: Forwarded 1 message\n  │ \n  │ Forwarded content snapshot:/);
  assert.match(output, /From: @alice\n  │ Source: Private source/);
  assert.match(output, /decision context survives durable resolve/);
});

test("message resolve command fails closed for unknown ids", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 404,
        data: null,
        error: "Message not found",
        errorCode: "NOT_FOUND",
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await messageResolveCommand.handler(ctx, "4f9c2210"); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "NOT_FOUND");
      assert.equal(err.message, "Message not found");
      assert.match(err.suggestedNextAction ?? "", /read --around only when you want nearby context/);
      return true;
    },
  );
});

test("message resolve says a message is behind the plan's history window, not that it is missing", async () => {
  const { io } = memoryIo();
  const error = "This message is older than the 30-day history on the Free plan. Upgrading to Pro restores the full history.";
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 404,
        data: null,
        error,
        errorCode: "HISTORY_LIMITED",
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await messageResolveCommand.handler(ctx, "4f9c2210"); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "HISTORY_LIMITED");
      assert.equal(err.message, error);
      assert.equal(err.suggestedNextAction, undefined, "no search or --around hint: neither reaches it");
      return true;
    },
  );
});

test("message resolve command does not pick an ambiguous short id", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 400,
        data: null,
        error: "Message short id is ambiguous",
        errorCode: "AMBIGUOUS_ID",
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await messageResolveCommand.handler(ctx, "aaaaaaaa"); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "AMBIGUOUS_ID");
      assert.equal(err.message, "Message short id is ambiguous");
      assert.match(err.suggestedNextAction ?? "", /full message UUID/);
      return true;
    },
  );
});

test("message resolve --forwarded asks for that forwarded message and prints it whole under the forward's header", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: string[] = [];
  const whole = ["Forwarded message 2:", "From: @alice", "Source: #design", "", `long body ${"z".repeat(3_000)} end`].join("\n");
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (_method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push(path);
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            message: {
              message_id: "facefeed-0000-0000-0000-000000000000",
              channel_type: "channel",
              channel_name: "proj-dx",
              timestamp: "2026-05-28T00:00:02.000Z",
              sender_type: "human",
              sender_name: "cindyz",
              content: "Forwarded 2 messages\n\nForwarded content snapshot: (cut)",
            },
            forwarded: { number: 2, total: 2, content: whole },
          },
        };
      },
    }) as any,
  });

  await messageResolveCommand.handler(ctx, "facefeed", { forwarded: "2" });

  assert.deepEqual(requests, ["/internal/agent-api/messages/facefeed/resolve?forwarded=2"]);
  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.match(output, /\[target=#proj-dx msg=facefeed /);
  assert.match(output, /@cindyz: Forwarded message 2:\n  │ From: @alice\n  │ Source: #design/);
  assert.ok(output.includes(`long body ${"z".repeat(3_000)} end`));
  assert.doesNotMatch(output, /Forwarded content snapshot/);
});

test("message resolve --forwarded refuses a non-number locally and shows the Server's range", async () => {
  const { io } = memoryIo();
  let requested = false;
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => {
        requested = true;
        return {
          ok: false,
          status: 400,
          data: null,
          error: "This message forwards 4 messages; ask for forwarded message 1 to 4.",
          errorCode: "FORWARDED_OUT_OF_RANGE",
          suggestedNextAction: "Use --forwarded 1 to 4.",
        };
      },
    }) as any,
  });

  for (const bad of ["0", "two", "-1"]) {
    await assert.rejects(
      async () => { await messageResolveCommand.handler(ctx, "facefeed", { forwarded: bad }); },
      (err: unknown) => err instanceof CliError && err.code === "INVALID_ARG",
    );
  }
  assert.equal(requested, false);

  await assert.rejects(
    async () => { await messageResolveCommand.handler(ctx, "facefeed", { forwarded: "5" }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "INVALID_ARG");
      assert.equal(err.message, "This message forwards 4 messages; ask for forwarded message 1 to 4.");
      assert.equal(err.suggestedNextAction, "Use --forwarded 1 to 4.");
      return true;
    },
  );
});
