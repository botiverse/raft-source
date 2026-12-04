// `raft-computer handover accept <server>` (#599 PR B): read the pending handover with this machine's key, a
// browser approval bound to it, the accept call with the live key, then the new key saved and the runner
// restarted. A lost answer is never silent: the old key is already dead, so the output says to run
// `raft-computer setup <server> --machine <id>` with the designee's own approval.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";

import { runHandoverAccept, type HandoverAcceptDeps } from "./handover";
import { CliExit } from "./output";
import { serverAttachmentPath } from "./paths";

const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const MACHINE_ID = "22222222-2222-4222-8222-222222222222";
const COMPUTER_ID = "33333333-3333-4333-8333-333333333333";
const HANDOVER_ID = "44444444-4444-4444-8444-444444444444";
const OLD_KEY = "sk_computer_old-key";
const NEW_KEY = "sk_computer_new-key";

type Reply = { status: number; body: Record<string, unknown> } | "drop";

async function withFakeServer<T>(
  routes: { self: Reply; accept?: Reply; authorize?: Reply },
  fn: (ctx: { url: string; home: string; calls: Array<{ path: string; key?: string; body: string }> }) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "raft-computer-handover-"));
  const calls: Array<{ path: string; key?: string; body: string }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const path = req.url ?? "";
      calls.push({ path, key: req.headers.authorization?.replace(/^Bearer /, ""), body });
      const reply = path === "/internal/computer/self" ? routes.self
        : path === "/internal/computer/handover/accept" ? routes.accept ?? { status: 404, body: {} }
        : path === "/api/auth/device/authorize" ? routes.authorize ?? { status: 404, body: {} }
        : { status: 404, body: {} };
      if (reply === "drop") {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const path = serverAttachmentPath(home, SERVER_ID);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      kind: "computer-attachment", serverId: SERVER_ID, serverSlug: "alpha", serverMachineId: "computer-1", apiKey: OLD_KEY, serverUrl: url,
    }), { mode: 0o600 });
    return await fn({ url, home, calls });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}

const SELF_PENDING: Reply = {
  status: 200,
  body: {
    computer: { computerId: COMPUTER_ID, computerName: "studio-mac", serverId: SERVER_ID, machineId: MACHINE_ID, machineName: "studio-mac", agentCount: 2 },
    pendingHandover: { handoverId: HANDOVER_ID, computerId: COMPUTER_ID, toName: "Dana Designee", expiresAt: "2026-11-24T10:00:00Z" },
  },
};
const CONSEQUENCES = [
  "You can now delete this Computer.",
  "You hold adoption rights on it: you can set it up again by its id.",
  "Its old machine key, if it had one, is retired and stays refused.",
  "This machine now appears in your legacy machines list.",
  "When someone can't view the context of an agent on it, you are now the person they are told to ask (display only).",
];
const ACCEPTED: Reply = {
  status: 201,
  body: { apiKey: NEW_KEY, computerId: COMPUTER_ID, machineId: MACHINE_ID, serverId: SERVER_ID, runnerCredentialGraceSeconds: 300, registrant: { moved: true, consequences: CONSEQUENCES } },
};

function deps(home: string, lines: string[], approvals: unknown[], extra: Partial<HandoverAcceptDeps> = {}): HandoverAcceptDeps {
  return {
    resolveRaftHome: () => home,
    resolveTargetServerId: async () => SERVER_ID,
    requestApproval: async (input) => {
      approvals.push(input.handover);
      return { outcome: "approved", credential: { baseUrl: "", migrateToken: "dvmt_designee", serverId: SERVER_ID, serverSlug: "alpha" } };
    },
    info: (line) => lines.push(line),
    ...extra,
  };
}

async function savedKey(home: string): Promise<string> {
  return (JSON.parse(await readFile(serverAttachmentPath(home, SERVER_ID), "utf8")) as { apiKey: string }).apiKey;
}

async function failsWith(code: string, run: () => Promise<void>): Promise<string> {
  const write = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = ((chunk: string | Uint8Array) => { captured += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    await assert.rejects(run(), (err: unknown) => err instanceof CliExit && err.code === code);
  } finally {
    process.stderr.write = write;
  }
  return captured;
}

test("accept: an approval bound to the pending handover, the accept with the live key, the new key saved, the runner restarted, and the 5-minute note", async () => {
  await withFakeServer({ self: SELF_PENDING, accept: ACCEPTED }, async ({ home, calls }) => {
    const lines: string[] = [];
    const approvals: unknown[] = [];
    let restarted = 0;
    await runHandoverAccept({ serverSlug: "/alpha" }, deps(home, lines, approvals, { restart: async () => { restarted += 1; } }));

    assert.deepEqual(approvals, [{ handoverId: HANDOVER_ID, computerId: COMPUTER_ID }], "the approval is bound to that handover");
    const accept = calls.find((call) => call.path === "/internal/computer/handover/accept")!;
    assert.equal(accept.key, OLD_KEY, "the machine's proof is its current key");
    assert.deepEqual(JSON.parse(accept.body), { migrateToken: "dvmt_designee" });
    assert.equal(await savedKey(home), NEW_KEY);
    assert.equal(restarted, 1);
    const out = lines.join("\n");
    assert.match(out, /Handed over: studio-mac on \/alpha is now attached by you\./);
    assert.match(out, /If this Computer doesn't reconnect within 5 minutes, agents running now get 401 and recover at their next start\./);
    assert.match(out, new RegExp(`If this command's result was lost, run \`raft-computer setup /alpha --machine ${MACHINE_ID}\` and approve with your own account`));
    assert.match(out, /Claude and Codex sign-ins of the person who attached this Computer before you stay in use on this machine until they sign out here: sign in with your own/);
    assert.match(out, /This machine is now registered to you as well:\n  You can now delete this Computer\.\n  You hold adoption rights on it: you can set it up again by its id\.\n  Its old machine key, if it had one, is retired and stays refused\.\n  This machine now appears in your legacy machines list\.\n  When someone can't view the context of an agent on it, you are now the person they are told to ask \(display only\)\./);
    assert.ok(!out.includes(NEW_KEY) && !out.includes("dvmt_designee"), "neither the key nor the token is printed");
  });
});

test("a lost answer: the old key stays saved and the output names setup --machine with the designee's approval", async () => {
  await withFakeServer({ self: SELF_PENDING, accept: "drop" }, async ({ home }) => {
    const lines: string[] = [];
    const err = await failsWith("HANDOVER_RESULT_UNKNOWN", () => runHandoverAccept({ serverSlug: "/alpha" }, deps(home, lines, [])));
    assert.equal(await savedKey(home), OLD_KEY, "nothing to save: the new key never arrived");
    const saved = JSON.parse(await readFile(serverAttachmentPath(home, SERVER_ID), "utf8")) as { machineId?: string };
    assert.equal(saved.machineId, MACHINE_ID, "the attachment names its machine, so the printed setup --machine recognizes it");
    assert.match(err + lines.join("\n"), new RegExp(`raft-computer setup /alpha --machine ${MACHINE_ID}`));
  });
});

test("nothing pending, a refused accept, or a key the server no longer takes: refused, the saved key unchanged", async () => {
  await withFakeServer({ self: { status: 200, body: { ...SELF_PENDING.body, pendingHandover: null } } }, async ({ home }) => {
    const approvals: unknown[] = [];
    await failsWith("HANDOVER_NONE", () => runHandoverAccept({ serverSlug: "/alpha" }, deps(home, [], approvals)));
    assert.deepEqual(approvals, [], "no approval is asked for");
  });
  await withFakeServer({ self: SELF_PENDING, accept: { status: 409, body: { code: "handover_not_accepted", error: "This Computer can't be handed over to you now." } } }, async ({ home }) => {
    const err = await failsWith("HANDOVER_REFUSED", () => runHandoverAccept({ serverSlug: "/alpha" }, deps(home, [], [])));
    assert.match(err, /can't be handed over to you now/);
    assert.equal(await savedKey(home), OLD_KEY);
  });
  await withFakeServer({ self: { status: 401, body: { error: "Invalid computer credential" } } }, async ({ home }) => {
    await failsWith("HANDOVER_KEY_REFUSED", () => runHandoverAccept({ serverSlug: "/alpha" }, deps(home, [], [])));
  });
});

test("the approval: a handover the server says is no longer pending is told apart from a server too old for handovers", async () => {
  const noApprovalDeps = (home: string): HandoverAcceptDeps => ({ resolveRaftHome: () => home, resolveTargetServerId: async () => SERVER_ID, info: () => {} });
  await withFakeServer({ self: SELF_PENDING, authorize: { status: 400, body: { code: "grant_invalid", error: "grant.handoverId does not name a pending handover of that Computer" } } }, async ({ home, calls }) => {
    const err = await failsWith("HANDOVER_NOT_PENDING", () => runHandoverAccept({ serverSlug: "/alpha" }, noApprovalDeps(home)));
    assert.match(err, /handover is no longer pending/);
    assert.doesNotMatch(err, /old daemon/);
    const authorize = calls.find((call) => call.path === "/api/auth/device/authorize")!;
    const { grant } = JSON.parse(authorize.body) as { grant: Record<string, unknown> };
    assert.deepEqual(
      { kind: grant.kind, handoverId: grant.handoverId, computerId: grant.computerId },
      { kind: "computer_migrate", handoverId: HANDOVER_ID, computerId: COMPUTER_ID },
      "the grant is bound to the handover when it is created",
    );
    assert.equal(await savedKey(home), OLD_KEY);
  });
  await withFakeServer({ self: SELF_PENDING, authorize: { status: 400, body: { code: "grant_kind_unsupported", error: "unsupported" } } }, async ({ home }) => {
    await failsWith("HANDOVER_SERVER_TOO_OLD", () => runHandoverAccept({ serverSlug: "/alpha" }, noApprovalDeps(home)));
  });
});

test("a machine registered by a third person: the output names them and says the Computer still depends on their account", async () => {
  const thirdParty: Reply = { status: 201, body: { ...(ACCEPTED as { body: Record<string, unknown> }).body, registrant: { moved: false, registeredBy: "Otto Admin" } } };
  await withFakeServer({ self: SELF_PENDING, accept: thirdParty }, async ({ home }) => {
    const lines: string[] = [];
    await runHandoverAccept({ serverSlug: "/alpha" }, deps(home, lines, []));
    const out = lines.join("\n");
    assert.match(out, /This machine stays registered to Otto Admin: the Computer still depends on Otto Admin's account \(if that account is deleted, so is this Computer\)\./);
    assert.doesNotMatch(out, /registered to you/);
  });
});

test("the approval code is shown: the designee types it on the approval page", async () => {
  await withFakeServer({ self: SELF_PENDING, accept: ACCEPTED }, async ({ home }) => {
    const shown: Array<{ userCode: string; verifyUrl: string; purpose: string; serverSlug?: string }> = [];
    let stopped = 0;
    await runHandoverAccept({ serverSlug: "/alpha" }, {
      ...deps(home, [], []),
      requestApproval: async (_input, options) => {
        options?.onEvent?.({ kind: "login.device-code", verifyUrl: "https://raft.example/login/device", userCode: "WXYZ-2345", expiresAt: "2026-11-24T10:10:00Z", expiresInSeconds: 600 });
        return { outcome: "approved", credential: { baseUrl: "", migrateToken: "dvmt_designee", serverId: SERVER_ID, serverSlug: "alpha" } };
      },
      presentDeviceCode: (event, opts) => {
        shown.push({ userCode: event.userCode, verifyUrl: event.verifyUrl, purpose: opts.purpose, ...(opts.serverSlug ? { serverSlug: opts.serverSlug } : {}) });
        return () => { stopped += 1; };
      },
    });
    assert.deepEqual(shown, [{ userCode: "WXYZ-2345", verifyUrl: "https://raft.example/login/device", purpose: "approval", serverSlug: "alpha" }]);
    assert.equal(stopped, 1, "the Enter-to-open listener is removed once the approval is answered");
    assert.equal(await savedKey(home), NEW_KEY);
  });
});
