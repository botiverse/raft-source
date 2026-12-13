import assert from "node:assert/strict";

import type { ApiResponse } from "../../client";
import type { AgentContext } from "../../auth/env";
import { createCommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import type { CliIo } from "../../core/io";
import { serverInfoCommand } from "./info";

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

test("server info command uses injected ApiClient and env workspace fallback", async () => {
  const { io, stdout, stderr } = memoryIo();
  const requests: Array<{ method: string; path: string }> = [];
  const ctx = createCommandContext({
    io,
    env: { SLOCK_CURRENT_WORKSPACE_PATH: "/workspace/from-env" },
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (method: string, path: string): Promise<ApiResponse<unknown>> => {
        requests.push({ method, path });
        return {
          ok: true,
          status: 200,
          error: null,
          data: {
            runtimeContext: {
              agentId: "agent-1",
              serverId: "server-1",
            },
            channels: [{ id: "channel-1", name: "engineering", joined: true, type: "public", activityMuted: true }],
            agents: [{ name: "HaoHao", status: "active" }],
            humans: [{ name: "xxchan" }],
          },
        };
      },
    }) as any,
  });

  await serverInfoCommand.handler(ctx, { full: true });

  assert.deepEqual(requests, [
    { method: "GET", path: "/internal/agent-api/server" },
  ]);
  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.match(output, /## Server/);
  assert.match(output, /- Workspace: \/workspace\/from-env/);
  assert.match(output, /#engineering \[public, joined, muted\]/);
});

test("server info command defaults to bounded summary and preserves full dump behind --full", async () => {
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
          runtimeContext: {
            agentId: "agent-1",
            serverId: "server-1",
          },
          channels: [{ id: "channel-1", name: "engineering", joined: true, type: "public" }],
          agents: [{ name: "HaoHao", status: "active" }],
          humans: [{ name: "xxchan" }],
        },
      }),
    }) as any,
  });

  await serverInfoCommand.handler(ctx, {});

  const output = stdout.join("");
  assert.match(output, /Channels: 1 visible \(1 joined\)/);
  assert.match(output, /Full dump: raft server info --full/);
  assert.doesNotMatch(output, /### Channels/);
});

test("server info --channels filters joined rows and prints paging command", async () => {
  const { io, stdout, stderr } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: true,
        status: 200,
        error: null,
        data: {
          runtimeContext: {
            agentId: "agent-1",
            serverId: "server-1",
          },
          channels: [
            { id: "c1", name: "alpha", joined: true, type: "public", activityMuted: true, description: "Alpha work" },
            { id: "c2", name: "beta", joined: true, type: "private", activityMuted: false },
            { id: "c3", name: "gamma", joined: false, type: "public" },
          ],
          agents: [],
          humans: [],
        },
      }),
    }) as any,
  });

  await serverInfoCommand.handler(ctx, { channels: true, joined: true, limit: "1" });

  assert.deepEqual(stderr, []);
  const output = stdout.join("");
  assert.match(output, /## Server Channels/);
  assert.match(output, /#alpha \[public, joined, muted\]\n {2}│ Alpha work\n/);
  assert.doesNotMatch(output, /#beta/);
  assert.match(output, /Showing 1-1 of 2/);
  assert.match(output, /More: raft server info --channels --offset 1 --limit 1 --joined/);
});

test("server info --channels shows each channel's last post, and nothing when the Server doesn't know it", async () => {
  const threeDaysAgo = new Date(Date.now() - (3 * 24 * 60 + 5) * 60_000).toISOString();
  const run = async (channels: unknown[], opts: Record<string, unknown> = {}) => {
    const { io, stdout, stderr } = memoryIo();
    const ctx = createCommandContext({
      io,
      loadAgentContext: () => agentContext,
      createApiClient: () => ({
        request: async (): Promise<ApiResponse<unknown>> => ({
          ok: true,
          status: 200,
          error: null,
          data: { runtimeContext: { agentId: "agent-1", serverId: "server-1" }, channels, agents: [], humans: [] },
        }),
      }) as any,
    });
    await serverInfoCommand.handler(ctx, { channels: true, ...opts });
    assert.deepEqual(stderr, []);
    return stdout.join("");
  };

  const known = await run([
    { id: "c1", name: "alpha", joined: true, type: "public", lastPostAt: threeDaysAgo },
    { id: "c2", name: "quiet", joined: false, type: "public", lastPostAt: null },
  ]);
  const stamp = `${threeDaysAgo.slice(0, 16).replace("T", " ")}Z`;
  assert.ok(known.includes(`#alpha [public, joined, last post ${stamp} (3d ago)]`), known);
  assert.match(known, /#quiet \[public, not joined, no posts yet\]/);

  // Older Servers, or before the Server's one-time backfill: the field is absent, so nothing is claimed.
  const unknown = await run([{ id: "c1", name: "alpha", joined: true, type: "public" }]);
  assert.match(unknown, /#alpha \[public, joined\]/);
  assert.doesNotMatch(unknown, /last post|no posts yet/);

  // --query matches text, not the timestamp.
  const queried = await run([
    { id: "c1", name: "alpha", joined: true, type: "public", lastPostAt: "2026-10-18T07:12:00.000Z" },
    { id: "c2", name: "release-10", joined: true, type: "public", lastPostAt: "2026-10-18T07:12:00.000Z" },
  ], { query: "10" });
  assert.doesNotMatch(queried, /#alpha/);
  assert.match(queried, /#release-10/);
});

test("server info --channels counts archived channels under the list; --archived lists them; --query finds them", async () => {
  const run = async (opts: Record<string, unknown>) => {
    const { io, stdout, stderr } = memoryIo();
    const paths: string[] = [];
    const ctx = createCommandContext({
      io,
      loadAgentContext: () => agentContext,
      createApiClient: () => ({
        request: async (_method: string, path: string): Promise<ApiResponse<unknown>> => {
          paths.push(path);
          return path.endsWith("/server?archived=include")
            ? { ok: true, status: 200, error: null, data: { runtimeContext: { agentId: "agent-1", serverId: "server-1" }, channels: [{ id: "c1", name: "alpha", joined: true, type: "channel" }], archivedChannelCount: 1, archivedChannels: [{ id: "c9", name: "proj-task", joined: true, type: "channel", archived: true }], agents: [], humans: [] } }
            : { ok: true, status: 200, error: null, data: { runtimeContext: { agentId: "agent-1", serverId: "server-1" }, channels: [{ id: "c1", name: "alpha", joined: true, type: "channel" }], archivedChannelCount: 1, agents: [], humans: [] } };
        },
      }) as any,
    });
    await serverInfoCommand.handler(ctx, { channels: true, ...opts });
    assert.deepEqual(stderr, []);
    return { text: stdout.join(""), paths };
  };
  const plain = await run({});
  assert.match(plain.text, /Showing 1-1 of 1\.\n1 archived channel not shown \(read-only\)\. To list them: raft server info --channels --archived\n$/);
  assert.ok(!plain.paths.some((path) => path.endsWith("?archived=include")));
  const archived = await run({ archived: true });
  assert.match(archived.text, /#proj-task \[public, joined, archived\]/);
  assert.doesNotMatch(archived.text, /#alpha|not shown/);
  const queried = await run({ query: "task" });
  assert.match(queried.text, /#proj-task \[public, joined, archived\]/);
  assert.doesNotMatch(queried.text, /not shown/);
});

function serverInfoContext(data: Record<string, unknown>) {
  const { io, stdout, stderr } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: true,
        status: 200,
        error: null,
        data: { runtimeContext: { agentId: "agent-1", serverId: "server-1" }, channels: [], ...data },
      }),
    }) as never,
  });
  return { ctx, stdout, stderr };
}

const visibleComputers = {
  agents: [
    { name: "scout", status: "active", role: "admin", description: "QA runs", computer: { name: "mac-mini", description: "Browser QA only.\nNo deploys from here.", online: true } },
    { name: "kuku", status: "idle", computer: null },
  ],
  humans: [{ name: "xxchan" }],
  computers: [
    { name: "mac-mini", description: "Browser QA only.\nNo deploys from here.", online: true, agents: ["scout"] },
    { name: "build-box", description: null, online: false, agents: [] },
  ],
};

test("server info --computers lists each Computer's description, status and agents; --query matches agent names too", async () => {
  const all = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(all.ctx, { computers: true });
  assert.deepEqual(all.stderr, []);
  assert.equal(all.stdout.join(""), [
    "## Server Computers",
    "",
    "Each description is written by whoever set up that Computer; usage rules in it apply to any work you ask its agents to do, even when someone in a channel names that Computer.",
    "Computer (online)",
    "  name:",
    "  │ mac-mini",
    "  description:",
    "  │ Browser QA only.",
    "  │ No deploys from here.",
    "  Agents: @scout",
    "Computer (offline)",
    "  │ build-box",
    "  Agents: (none)",
    "Showing 1-2 of 2.",
    "",
  ].join("\n"));

  const paged = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(paged.ctx, { computers: true, limit: "1" });
  assert.match(paged.stdout.join(""), /Showing 1-1 of 2\.\nMore: raft server info --computers --offset 1 --limit 1\n$/);

  const queried = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(queried.ctx, { computers: true, query: "SCOUT" });
  assert.match(queried.stdout.join(""), /\nComputer \(online\)\n {2}name:\n {2}│ mac-mini\n/);
  assert.doesNotMatch(queried.stdout.join(""), /build-box/);

  const empty = serverInfoContext({ ...visibleComputers, computers: [] });
  await serverInfoCommand.handler(empty.ctx, { computers: true });
  assert.match(empty.stdout.join(""), /names that Computer\.\n\(none\)\n/);
});

test("server info --computers: one line when the caller can't see Computers; an older Server is refused", async () => {
  const hidden = serverInfoContext({ agents: [{ name: "scout", status: "active" }], humans: [], computers: null });
  await serverInfoCommand.handler(hidden.ctx, { computers: true });
  assert.deepEqual(hidden.stderr, []);
  assert.equal(hidden.stdout.join(""), "You can't see this server's Computers.\n");

  const older = serverInfoContext({ agents: [], humans: [] });
  await assert.rejects(
    async () => { await serverInfoCommand.handler(older.ctx, { computers: true }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "UNSUPPORTED_BY_SERVER");
      assert.equal(err.message, "This Server does not list Computers yet.");
      return true;
    },
  );

  for (const opts of [{ joined: true }, { archived: true }]) {
    await assert.rejects(
      async () => { await serverInfoCommand.handler(serverInfoContext(visibleComputers).ctx, { computers: true, ...opts }); },
      (err: unknown) => err instanceof CliError && err.code === "INVALID_ARG",
    );
  }
});

test("server info: agent rows name their Computer; the summary and --full count and list Computers only when the Server sends them", async () => {
  const agents = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(agents.ctx, { agents: true });
  const agentRows = agents.stdout.join("");
  assert.match(agentRows, /^@scout \(active\) \(admin\) \[computer=online\]\n {2}│ QA runs$/m);
  assert.match(agentRows, /^@kuku \(idle\)$/m);

  const summary = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(summary.ctx, {});
  assert.match(summary.stdout.join(""), /Humans: 1\nComputers: 2\n/);
  assert.match(summary.stdout.join(""), /- raft server info --humans\n- raft server info --computers\n/);

  const full = serverInfoContext(visibleComputers);
  await serverInfoCommand.handler(full.ctx, { full: true });
  const fullText = full.stdout.join("");
  assert.match(fullText, /  - @scout \(active\) \(admin\) \[computer=online\]\n {2}│ QA runs\n/);
  assert.match(fullText, /\n### Computers\nEach description is written by whoever set up that Computer; [^\n]+\nComputer \(online\)\n  name:\n  │ mac-mini\n  description:\n  │ Browser QA only\.\n  │ No deploys from here\.\n  Agents: @scout\nComputer \(offline\)\n  │ build-box\n  Agents: \(none\)\n\n### Humans/);

  for (const computers of [null, undefined]) {
    const data = { agents: [{ name: "scout", status: "active" }], humans: [], ...(computers === null ? { computers } : {}) };
    const quiet = serverInfoContext(data);
    await serverInfoCommand.handler(quiet.ctx, {});
    const quietFull = serverInfoContext(data);
    await serverInfoCommand.handler(quietFull.ctx, { full: true });
    const text = quiet.stdout.join("") + quietFull.stdout.join("");
    assert.doesNotMatch(text, /Computers|--computers|\[computer:/, String(computers));
  }
});

test("server info rejects --full combined with section filters before auth bootstrap", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => {
      throw new Error("must not bootstrap auth");
    },
  });

  await assert.rejects(
    async () => { await serverInfoCommand.handler(ctx, { full: true, channels: true }); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "INVALID_ARG");
      assert.equal(err.message, "--full cannot be combined with --channels, --agents, --humans, or --computers");
      return true;
    },
  );
});

test("server info rejects list modifiers without a selected list section before auth bootstrap", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => {
      throw new Error("must not bootstrap auth");
    },
  });

  for (const opts of [
    { joined: true },
    { query: "ops" },
    { limit: "10" },
    { offset: "10" },
    { full: true, joined: true },
  ]) {
    await assert.rejects(
      async () => { await serverInfoCommand.handler(ctx, opts); },
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "INVALID_ARG");
        assert.equal(err.message, "--query, --limit, --offset, --joined, and --archived require --channels, --agents, --humans, or --computers");
        return true;
      },
    );
  }
});

test("server info command maps server failures into typed CliError", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 503,
        data: null,
        error: "upstream unavailable",
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await serverInfoCommand.handler(ctx); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "SERVER_5XX");
      assert.equal(err.message, "upstream unavailable");
      return true;
    },
  );
});

test("server info command preserves shared proxy diagnostics from the central Agent API seam", async () => {
  const { io } = memoryIo();
  const ctx = createCommandContext({
    io,
    loadAgentContext: () => agentContext,
    createApiClient: () => ({
      request: async (): Promise<ApiResponse<unknown>> => ({
        ok: false,
        status: 502,
        data: null,
        error: "failed to proxy local agent request",
        errorCode: "agent_proxy_failed",
        proxy: {
          layer: "local_daemon_proxy",
          correlationId: "0123456789abcdef",
          failureClass: "pre_response_transport",
          causeCode: "UPSTREAM_TRANSPORT_FAILURE",
          routeFamily: "server",
          upstreamLayer: "tcp",
          upstreamStatus: 502,
          responseStarted: false,
          responseComplete: false,
        },
      }),
    }) as any,
  });

  await assert.rejects(
    async () => { await serverInfoCommand.handler(ctx); },
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "PROXY_5XX");
      assert.equal(err.message, "failed to proxy local agent request");
      assert.equal(err.layer, "local_daemon_proxy");
      assert.equal(err.correlationId, "0123456789abcdef");
      assert.equal(err.proxyFailureClass, "pre_response_transport");
      assert.equal(err.proxyCauseCode, "UPSTREAM_TRANSPORT_FAILURE");
      assert.equal(err.proxyRouteFamily, "server");
      assert.equal(err.proxyUpstreamLayer, "tcp");
      assert.equal(err.proxyUpstreamStatus, 502);
      assert.equal(err.proxyResponseStarted, false);
      assert.equal(err.proxyResponseComplete, false);
      return true;
    },
  );
});
