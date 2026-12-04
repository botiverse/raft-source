// The reads of an agent's session every agent host shares
// (agentTranscriptService.ts): session transcript, feedback transcript and
// View Context. The host is faked: the legacy host's wiring is
// agentProcessManager.agentTranscript.test.ts, core's (both hosts)
// core.test.ts; the reads themselves are agentProcessManager.sessionTranscript
// and agentProcessManager.feedbackTranscriptHonesty tests.
//
// RED proof: answer an unbound read as "nothing held" and the refusal
// assertions fail; let the server's `sessionLookup` win over the held session
// and the held runtime is not read; read the runtime session home from
// anywhere but the host and the searched path is not folded to `~`.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { noopTracer, type AgentConfig } from "@botiverse/raft-shared";
import { AgentTranscriptService, type AgentTranscriptHost } from "./agentTranscriptService";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

async function withService(run: (input: { service: AgentTranscriptService; root: string; dataDir: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "slock-agent-transcript-service-"));
  const dataDir = path.join(root, "agents");
  await mkdir(dataDir, { recursive: true });
  try {
    await run({ service: new AgentTranscriptService({ dataDir, slockHome: root }), root, dataDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function host(root: string, overrides: Partial<AgentTranscriptHost> = {}): AgentTranscriptHost {
  return {
    heldSession: () => null,
    runtimeSessionHomeDir: () => root,
    machineDir: () => null,
    uploadTarget: () => ({ serverUrl: "https://daemon.example.com", daemonApiKey: "sk_machine_test", workerUrl: null, tracer: noopTracer, fetchImpl: async () => new Response(null, { status: 500 }) }),
    handleContextViewRequest: async () => {},
    ...overrides,
  };
}

test("unbound: a transcript read refuses and a View Context request is dropped, never answered as 'nothing held'", async () => {
  await withService(async ({ service }) => {
    await assert.rejects(service.getSessionTranscript(AGENT), /no agent host bound/);
    await assert.rejects(service.collectFeedbackTranscript(AGENT, "report-1"), /no agent host bound/);
    await service.handleAgentContextViewRequest({ type: "agent:context_view_request" });
  });
});

test("nothing held: the read names what it searched, folded against the host's runtime session home", async () => {
  await withService(async ({ service, root, dataDir }) => {
    service.bindHost(host(root));
    await mkdir(path.join(dataDir, AGENT), { recursive: true });
    const result = await service.getSessionTranscript(AGENT);
    assert.equal(result.reasonCode, "no_config_in_memory");
    assert.equal(result.workspaceDirPresent, true);
    assert.deepEqual(result.searchedPaths, [`~${path.sep}agents${path.sep}${AGENT}`]);
  });
});

test("the held session wins over the request's sessionLookup; the lookup fills the gap only when nothing is held", async () => {
  await withService(async ({ service, root }) => {
    let held: ReturnType<AgentTranscriptHost["heldSession"]> = {
      config: { runtime: "codex" } as AgentConfig,
      sessionId: null,
      runtimeHomeDir: root,
      launchId: null,
      processInstanceId: null,
    };
    service.bindHost(host(root, { heldSession: (agentId) => (agentId === AGENT ? held : null) }));
    const serverLookup = { runtime: "claude", model: null, sessionId: "server-session", sessionHomeEnv: null } as never;

    const fromHost = await service.getSessionTranscript(AGENT, { serverLookup });
    assert.equal(fromHost.runtime, "codex", "the host's config");
    assert.equal(fromHost.reasonCode, "no_session_id", "the server's session id is not borrowed");

    held = null;
    const fromServer = await service.getSessionTranscript(AGENT, { serverLookup });
    assert.equal(fromServer.runtime, "claude");
    assert.equal(fromServer.sessionId, "server-session");
  });
});

test("a View Context request goes to the bound host's context view", async () => {
  await withService(async ({ service, root }) => {
    const frames: unknown[] = [];
    service.bindHost(host(root, { handleContextViewRequest: async (frame) => { frames.push(frame); } }));
    const frame = { type: "agent:context_view_request", agentId: AGENT };
    await service.handleAgentContextViewRequest(frame);
    assert.deepEqual(frames, [frame]);
  });
});
