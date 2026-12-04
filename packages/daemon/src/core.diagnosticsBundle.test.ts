// #132: the report-issue diagnostics bundle at the core boundary: the
// capability is advertised only with the Computer's packer, the packer gets a
// time window and nothing else, and the outcome rides on the transcript result.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE, type ServerToMachineMessage } from "@botiverse/raft-shared";
import { DaemonCore } from "./core";
import type { WebSocketLike } from "./connection";
import type { ComputerReportIssueDiagnosticsExporter } from "./feedbackDiagnosticsBundle";

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
  terminate(): void { this.readyState = 3; this.emit("close", 1006, Buffer.from("")); }
  emitOpen(): void { this.readyState = 1; this.emit("open"); }
  emitServerMessage(message: ServerToMachineMessage): void { this.emit("message", Buffer.from(JSON.stringify(message))); }
}

let seq = 0;
async function start(opts: { exporter?: ComputerReportIssueDiagnosticsExporter; privacyMode?: boolean; serverUrl?: string }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "raft-daemon-diag-bundle-"));
  let socket!: FakeWebSocket;
  const core = new DaemonCore({
    serverUrl: opts.serverUrl ?? "https://api.raft.build",
    apiKey: `sk_machine_diag_${process.pid}_${++seq}`,
    slockHome: root,
    dataDir: path.join(root, "agents"),
    machineStateDir: path.join(root, "machines"),
    ...(opts.privacyMode !== undefined ? { privacyMode: opts.privacyMode } : {}),
    ...(opts.exporter ? { exportComputerReportIssueDiagnostics: opts.exporter } : {}),
    runtimeDetector: () => ({ ids: [], versions: {} }),
    connectionOptions: { wsFactory: () => { socket = new FakeWebSocket(); return socket; } },
  });
  // Uploads go through core's feedback upload service (feedbackUploadService.ts), not the agent host.
  const uploader = (core as unknown as { feedbackUploadService: Record<string, unknown> }).feedbackUploadService;
  // The transcript comes from core's transcript service (agentTranscriptService.ts), not the agent host.
  (core as unknown as { agentTranscriptService: Record<string, unknown> }).agentTranscriptService.collectFeedbackTranscript = async () => ({ reachable: true });
  uploader.uploadTranscriptOutcome = async () => "not_attempted";
  uploader.uploadAgentEventTail = async () => "not_attempted";
  core.start();
  socket.emitOpen();
  return {
    socket,
    stop: async () => {
      await core.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const ready = (socket: FakeWebSocket) => socket.sent.find((frame) => frame.type === "ready") as { capabilities?: string[] } | undefined;
const results = (socket: FakeWebSocket) => socket.sent.filter((frame) => frame.type === "agent:diagnostic:feedback_transcript_result");
const bundleResults = (socket: FakeWebSocket) => socket.sent.filter((frame) => frame.type === "agent:diagnostic:feedback_diagnostics_bundle_result");
const REQUEST = { scope: "full_bundle" as const, from: "2026-11-24T08:00:00.000Z", to: "2026-11-24T09:01:00.000Z" };
const feedbackRequest = (diagnosticsBundle?: unknown): ServerToMachineMessage => ({
  type: "agent:diagnostic:feedback_transcript",
  agentId: "agent-1",
  feedbackReportId: "report-1",
  requestId: "request-1",
  ...(diagnosticsBundle !== undefined ? { diagnosticsBundle } : {}),
} as ServerToMachineMessage);

describe("core: feedback diagnostics bundle (#132)", () => {
  test("advertised only when the Computer passed its packer", async () => {
    for (const withHook of [true, false]) {
      const started = await start(withHook ? { exporter: async () => ({ ok: false, code: "diagnostics_busy" }) } : {});
      try {
        await waitFor(() => ready(started.socket) !== undefined, "ready");
        assert.equal(ready(started.socket)!.capabilities?.includes(DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE), withHook);
      } finally {
        await started.stop();
      }
    }
  });

  test("not advertised without a feedback upload receiver (a server that is not Raft's)", async () => {
    const started = await start({ serverUrl: "https://raft.selfhosted.example", exporter: async () => ({ ok: false, code: "diagnostics_busy" }) });
    try {
      await waitFor(() => ready(started.socket) !== undefined, "ready");
      assert.equal(ready(started.socket)!.capabilities?.includes(DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE), false);
    } finally {
      await started.stop();
    }
  });

  test("the packer gets the window only; the transcript result does not wait, the final outcome comes in its own frame", async () => {
    const windows: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = await start({ exporter: async (window) => {
      windows.push(window);
      await gate;
      return { ok: false, code: "diagnostics_rate_limited", retryAfterMs: 60_000 };
    } });
    try {
      started.socket.emitServerMessage(feedbackRequest(REQUEST));
      await waitFor(() => results(started.socket).length === 1, "transcript result");
      assert.equal("diagnosticsBundle" in results(started.socket)[0]!, false, "not finished: not in the transcript result");
      assert.equal(bundleResults(started.socket).length, 0);
      assert.deepEqual(windows, [{ from: new Date(REQUEST.from), to: new Date(REQUEST.to) }]);
      release();
      await waitFor(() => bundleResults(started.socket).length === 1, "bundle result");
      const frame = bundleResults(started.socket)[0]!;
      assert.deepEqual({ agentId: frame.agentId, feedbackReportId: frame.feedbackReportId, requestId: frame.requestId }, { agentId: "agent-1", feedbackReportId: "report-1", requestId: "request-1" });
      assert.equal((frame.diagnosticsBundle as { status: string }).status, "rate_limited");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(bundleResults(started.socket).length, 1, "exactly once");
    } finally {
      await started.stop();
    }
  });

  test("a request with a path is rejected and nothing is packed; no request, no field", async () => {
    let packs = 0;
    const started = await start({ exporter: async () => { packs += 1; return { ok: false, code: "diagnostics_busy" }; } });
    try {
      started.socket.emitServerMessage(feedbackRequest({ ...REQUEST, path: "/home/u/.ssh" }));
      await waitFor(() => results(started.socket).length === 1 && bundleResults(started.socket).length === 1, "results");
      assert.equal((bundleResults(started.socket)[0]!.diagnosticsBundle as { status: string }).status, "rejected");
      // Already finished when the transcript was ready: carried there too.
      assert.equal((results(started.socket)[0]!.diagnosticsBundle as { status: string }).status, "rejected");
      started.socket.emitServerMessage(feedbackRequest());
      await waitFor(() => results(started.socket).length === 2, "second result");
      assert.equal("diagnosticsBundle" in results(started.socket)[1]!, false);
      assert.equal(bundleResults(started.socket).length, 1, "no request, no bundle frame");
      assert.equal(packs, 0);
    } finally {
      await started.stop();
    }
  });

  test("privacy mode: refused, nothing packed", async () => {
    let packs = 0;
    const started = await start({ privacyMode: true, exporter: async () => { packs += 1; return { ok: false, code: "diagnostics_busy" }; } });
    try {
      started.socket.emitServerMessage(feedbackRequest(REQUEST));
      await waitFor(() => bundleResults(started.socket).length === 1, "bundle result");
      assert.equal((bundleResults(started.socket)[0]!.diagnosticsBundle as { status: string }).status, "rejected");
      assert.equal(packs, 0);
    } finally {
      await started.stop();
    }
  });
});
