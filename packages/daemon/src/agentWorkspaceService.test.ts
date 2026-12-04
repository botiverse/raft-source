// The agent workspaces every agent host shares (agentWorkspaceService.ts):
// scan, delete, full reset, file browsing and skills. The host is faked: the
// legacy host's wiring is agentProcessManager.agentWorkspace.test.ts, core's
// (both hosts) core.test.ts.
//
// RED proof: ask only `isRunningElsewhere` (not the bound host) and the held
// workspace is deleted; skip `forgetDeletedAgent` / `forgetResetAgent` and the
// forgotten lists stay empty; keep the scan cache after a delete and the
// deleted workspace is still listed; read the config from nowhere and the
// skills request runs as `claude`.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentConfig } from "@botiverse/raft-shared";
import { AgentSessionState } from "./agentSessionState";
import { AgentWorkspaceService, type AgentWorkspaceHost } from "./agentWorkspaceService";
import type { OarSkillCatalog, OarSkillsRequest } from "./runtimeSkills/oarSkills";

const AGENT = "7c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

async function withService(
  run: (input: {
    service: AgentWorkspaceService;
    dataDir: string;
    sessionState: AgentSessionState;
    bind: (overrides?: Partial<AgentWorkspaceHost>) => { deleted: string[]; reset: string[]; events: Array<[string, Record<string, unknown>, string | undefined]> };
  }) => Promise<void>,
  options: { oarSkills?: OarSkillCatalog | null; serverId?: string | null } = {},
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "slock-agent-workspace-service-"));
  const dataDir = path.join(root, "agents");
  await mkdir(dataDir, { recursive: true });
  try {
    const sessionState = new AgentSessionState({ dataDir });
    const service = new AgentWorkspaceService({
      dataDir,
      slockHome: root,
      connectedServerId: () => options.serverId ?? null,
      oarSkills: options.oarSkills ?? null,
      sessionState,
    });
    const bind = (overrides: Partial<AgentWorkspaceHost> = {}) => {
      const deleted: string[] = [];
      const reset: string[] = [];
      const events: Array<[string, Record<string, unknown>, string | undefined]> = [];
      service.bindHost({
        holdsAgent: () => false,
        agentConfig: () => null,
        forgetDeletedAgent: (agentId) => { deleted.push(agentId); },
        forgetResetAgent: (agentId) => { reset.push(agentId); },
        recordEvent: (name, attrs, status) => { events.push([name, attrs, status]); },
        ...overrides,
      });
      return { deleted, reset, events };
    };
    await run({ service, dataDir, sessionState, bind });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("delete: a workspace the bound host or another host holds is kept; a deleted one is forgotten and leaves the scan", async () => {
  await withService(async ({ service, dataDir, bind }) => {
    await mkdir(path.join(dataDir, AGENT), { recursive: true });
    let held = true;
    const { deleted } = bind({ holdsAgent: () => held });
    assert.deepEqual((await service.scanAllWorkspaces()).map((dir) => dir.directoryName), [AGENT]);

    assert.equal(await service.deleteWorkspaceDirectory(AGENT), false, "the bound host holds it");
    held = false;
    assert.equal(await service.deleteWorkspaceDirectory(AGENT, (agentId) => agentId === AGENT), false, "another host runs it");
    assert.deepEqual(deleted, []);

    assert.equal(await service.deleteWorkspaceDirectory(AGENT), true);
    await assert.rejects(stat(path.join(dataDir, AGENT)));
    assert.deepEqual(deleted, [AGENT], "the host forgets the deleted agent");
    assert.deepEqual(await service.scanAllWorkspaces(), [], "the cached scan is dropped");
  });
});

test("reset: clears the shared session hints and the host's, removes the workspace; refused for another server's", async () => {
  await withService(async ({ service, dataDir, sessionState, bind }) => {
    const { reset, events } = bind();
    await mkdir(path.join(dataDir, AGENT), { recursive: true });
    await writeFile(path.join(dataDir, AGENT, "MEMORY.md"), "memory\n");
    sessionState.lastSessions.write(AGENT, "codex", "session-1");
    sessionState.sessionSpecs.remember(AGENT, "session-1", { runtime: "codex", model: "gpt" });
    assert.ok(sessionState.lastSessions.read(AGENT));

    assert.equal(await service.resetWorkspace(AGENT), true);
    await assert.rejects(stat(path.join(dataDir, AGENT)));
    assert.equal(sessionState.lastSessions.read(AGENT), null);
    assert.equal(sessionState.sessionSpecs.sessionOf(AGENT), null);
    assert.deepEqual(reset, [AGENT]);

    assert.equal(await service.resetWorkspace("not-an-agent"), false);
    assert.deepEqual(reset, [AGENT], "a refused reset clears nothing");
    assert.equal(events.at(-1)?.[0], "daemon.agent.workspace_reset.refused");
    assert.equal(events.at(-1)?.[2], "error");
  });
});

test("files: listed and read under the agent's workspace on the data directory", async () => {
  await withService(async ({ service, dataDir }) => {
    await mkdir(path.join(dataDir, AGENT), { recursive: true });
    await writeFile(path.join(dataDir, AGENT, "notes.txt"), "hello\n");
    assert.deepEqual((await service.getFileTree(AGENT)).map((file) => file.name), ["notes.txt"]);
    const read = await service.readFile(AGENT, "notes.txt");
    assert.equal(read.content, "hello\n");
  });
});

test("skills: asked of OAR with the bound host's config for the runtime; none without a catalog", async () => {
  const requests: OarSkillsRequest[] = [];
  const catalog = {
    list: async (request: OarSkillsRequest) => {
      requests.push(request);
      return { kind: "ok", lists: { global: [], workspace: [{ name: "deploy", displayName: "deploy", description: "", userInvocable: true }] } };
    },
  } as unknown as OarSkillCatalog;
  await withService(async ({ service, dataDir, bind }) => {
    bind({ agentConfig: (agentId) => (agentId === AGENT ? { runtime: "codex" } as AgentConfig : null) });
    assert.deepEqual((await service.listSkills(AGENT)).workspace.map((skill) => skill.name), ["deploy"]);
    assert.equal(requests[0]?.runtime, "codex", "the host's config");
    assert.equal(requests[0]?.workspaceDir, path.join(dataDir, AGENT));
    await service.listSkills("agent-unknown", "cursor");
    assert.equal(requests[1]?.runtime, "cursor", "the hint wins");
    await service.listSkills("agent-unknown");
    assert.equal(requests[2]?.runtime, "claude", "nothing known: claude");
  }, { oarSkills: catalog });
  await withService(async ({ service }) => {
    assert.deepEqual(await service.listSkills(AGENT, "claude"), { global: [], workspace: [] });
  });
});

test("unbound: a delete is refused, never answered as 'no host holds it'; bound, the same delete goes through", async () => {
  await withService(async ({ service, dataDir, bind }) => {
    await mkdir(path.join(dataDir, AGENT), { recursive: true });
    assert.equal(await service.deleteWorkspaceDirectory(AGENT), false, "no legacy host bound");
    await stat(path.join(dataDir, AGENT));
    const { deleted } = bind();
    assert.equal(await service.deleteWorkspaceDirectory(AGENT), true);
    assert.deepEqual(deleted, [AGENT]);
  });
});
