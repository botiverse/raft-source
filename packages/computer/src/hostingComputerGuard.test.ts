import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOSTING_COMPUTER_REFUSED,
  hostingHomeFromTransportDir,
  refuseHostingComputerLifecycle,
  refuseHostingServerDetach,
  targetsHostingComputer,
} from "./hostingComputerGuard";
import { CliExit } from "./output";

const AGENT = "6a37f503-aa11-499f-ae44-c25280e9451a";
const SERVER = "bccd5969-5c94-498c-9221-625f87d5ca12";
const MACHINE = "0b5b3a50-44f0-4f41-b7c9-ca61bfc11427";

let root: string;
let prodHome: string;
let testHome: string;

function agentEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    SLOCK_AGENT_ID: AGENT,
    SLOCK_HOME: home,
    RAFT_HOME: home,
    SLOCK_CLI_TRANSPORT_DIR: path.join(home, "cli-transport", AGENT, "a7cded8b-16d7-4d5a-bcc8-058d59c2cf7f"),
    SLOCK_CURRENT_SERVER_ID: SERVER,
    RAFT_CURRENT_COMPUTER_ID: MACHINE,
    ...extra,
  };
}

function writeAttachment(home: string, serverId: string, machineId: string | null, serverSlug?: string): void {
  const dir = path.join(home, "computer", "servers", serverId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "runner.state.json"), JSON.stringify({ serverId, machineId, serverSlug }));
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "hosting-guard-"));
  prodHome = path.join(root, ".raft");
  testHome = path.join(root, ".stgc");
  mkdirSync(prodHome, { recursive: true });
  mkdirSync(testHome, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("hosting Computer guard (#proj-raft-computer:#125)", () => {
  it("refuses stop from an agent session aimed at the Computer hosting it, naming that Computer and how to target another", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let thrown: unknown;
    try {
      refuseHostingComputerLifecycle("stop", prodHome, agentEnv(prodHome));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CliExit);
    expect((thrown as CliExit).code).toBe(HOSTING_COMPUTER_REFUSED);
    const printed = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(printed).toContain(`Refusing to stop the Raft Computer at ${prodHome}: it runs this agent session`);
    // The "Next:" line offers only the way to target another home, never the refused command.
    expect(printed).toMatch(/Next: RAFT_HOME=<its home> raft-computer stop\n/);
    expect(printed).toContain("Nothing was changed: the command was refused before it started.");
  });

  it("refuses restart the same way", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => refuseHostingComputerLifecycle("restart", prodHome, agentEnv(prodHome))).toThrow(CliExit);
  });

  describe("detach", () => {
    it("refuses detaching the server this session runs on from the Computer hosting it", () => {
      writeAttachment(prodHome, SERVER, MACHINE, "raft");
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      for (const requested of ["/raft", "raft", SERVER]) {
        expect(() => refuseHostingServerDetach(requested, prodHome, agentEnv(prodHome))).toThrow(CliExit);
      }
      const printed = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(printed).toContain(`Refusing to detach /raft from the Raft Computer at ${prodHome}: this agent session runs on that server there`);
      expect(printed).toMatch(/Next: RAFT_HOME=<its home> raft-computer detach \/raft\n/);
    });

    it("allows detaching another server from the hosting Computer (a deleted one, say)", () => {
      writeAttachment(prodHome, SERVER, MACHINE, "raft");
      writeAttachment(prodHome, "a8bf3f4e-074e-4ba1-9384-4a4336e7f0bd", MACHINE, "old");
      expect(() => refuseHostingServerDetach("/old", prodHome, agentEnv(prodHome))).not.toThrow();
    });

    it("allows detaching the same server from a different Computer, and a person at a terminal", () => {
      writeAttachment(testHome, SERVER, "ca983cb8-30b9-4d53-8c55-aca954c8cec9", "raft");
      writeAttachment(prodHome, SERVER, MACHINE, "raft");
      expect(() => refuseHostingServerDetach("/raft", testHome, agentEnv(prodHome))).not.toThrow();
      expect(() => refuseHostingServerDetach("/raft", prodHome, { RAFT_HOME: prodHome })).not.toThrow();
    });
  });

  it("still refuses when the agent pointed SLOCK_HOME elsewhere but RAFT_HOME (which wins) still names the hosting home", () => {
    // The 12:43Z incident shape: the transport dir pins the hosting home whatever the shell's home variables say.
    expect(targetsHostingComputer(prodHome, agentEnv(prodHome, { SLOCK_HOME: testHome }))).toBe(true);
  });

  it("allows an agent to stop a different Computer under another home", () => {
    expect(targetsHostingComputer(testHome, agentEnv(prodHome, { SLOCK_HOME: testHome, RAFT_HOME: testHome }))).toBe(false);
    expect(() => refuseHostingComputerLifecycle("stop", testHome, agentEnv(prodHome))).not.toThrow();
  });

  it("never applies to a person at a terminal (no agent variables)", () => {
    expect(targetsHostingComputer(prodHome, { SLOCK_HOME: prodHome, RAFT_HOME: prodHome })).toBe(false);
    expect(targetsHostingComputer(prodHome, { ...agentEnv(prodHome), SLOCK_AGENT_ID: "" })).toBe(false);
  });

  it("matches an agent id the daemon had to sanitise in the transport path", () => {
    const env = agentEnv(prodHome, { SLOCK_AGENT_ID: "agent:1", SLOCK_CLI_TRANSPORT_DIR: path.join(prodHome, "cli-transport", "agent_1", "x") });
    expect(hostingHomeFromTransportDir(env)).toBe(prodHome);
  });

  it("matches the hosting home through a symlink", () => {
    const link = path.join(root, "raft-link");
    symlinkSync(prodHome, link);
    expect(targetsHostingComputer(link, agentEnv(prodHome))).toBe(true);
  });

  it("reads the hosting home only from a transport dir that names this agent", () => {
    expect(hostingHomeFromTransportDir(agentEnv(prodHome))).toBe(prodHome);
    expect(hostingHomeFromTransportDir(agentEnv(prodHome, { SLOCK_CLI_TRANSPORT_DIR: path.join(prodHome, "cli-transport", "other-agent", "x") }))).toBeNull();
    expect(hostingHomeFromTransportDir(agentEnv(prodHome, { SLOCK_CLI_TRANSPORT_DIR: undefined }))).toBeNull();
  });

  describe("without a usable transport dir, falls back to the session's attachment", () => {
    const noTransport = (home: string) => agentEnv(home, { SLOCK_CLI_TRANSPORT_DIR: undefined });

    it("refuses when the target home holds this session's server attachment with this machine id", () => {
      writeAttachment(prodHome, SERVER, MACHINE);
      expect(targetsHostingComputer(prodHome, noTransport(prodHome))).toBe(true);
    });

    it("allows a home whose attachment belongs to another machine, or that lacks this server", () => {
      writeAttachment(testHome, SERVER, "ca983cb8-30b9-4d53-8c55-aca954c8cec9");
      expect(targetsHostingComputer(testHome, noTransport(prodHome))).toBe(false);
      expect(targetsHostingComputer(prodHome, noTransport(prodHome))).toBe(false);
    });

    it("ignores a server id that would escape the servers directory", () => {
      writeAttachment(prodHome, SERVER, MACHINE);
      expect(targetsHostingComputer(prodHome, { ...noTransport(prodHome), SLOCK_CURRENT_SERVER_ID: `../servers/${SERVER}` })).toBe(false);
    });
  });
});
