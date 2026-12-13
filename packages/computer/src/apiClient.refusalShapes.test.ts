// The Computer's API clients read a Server refusal in both shapes: today's
// bodies (often no `code`) and the refusal's code (refusal refactor P3,
// docs/contracts/agent-api-refusals.md). Each changed branch is pinned for
// both here, against a local HTTP server (apiClient fetches through undici).
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  ComputerAttachClient,
  ComputerSelfClient,
  DeviceAuthClient,
  DeviceGrantRejectedError,
  DeviceLoopbackRejectedError,
  LegacyMachinesClient,
} from "./apiClient";

type Answer = { status: number; body?: unknown };

async function withServer<T>(answer: (req: IncomingMessage) => Answer, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const { status, body } = answer(req);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ATTACH_GRANT = { kind: "computer_attach", machineName: "m", hostname: "h", os: "darwin" } as const;
const LOOPBACK = { returnUri: "http://127.0.0.1:53682/callback", codeChallenge: "c".repeat(43) };
const STEP = /ask an admin to unset SLOCK_DEVICE_LOGIN_ENABLED/;

test("device authorize 404, in every shape (switched off, in-route check, no route): device login is not enabled, with the step", async () => {
  for (const body of [
    { error: "Not found", code: "not_found", path: "/api/auth/device/authorize" },
    { code: "device_login_disabled", error: "Device login is not enabled" },
    undefined,
  ]) {
    await withServer(() => ({ status: 404, body }), async (url) => {
      await assert.rejects(new DeviceAuthClient(url).authorize("raft-computer"), (err: Error) => {
        assert.match(err.message, /^device login is not enabled on this server \(/, JSON.stringify(body));
        assert.match(err.message, STEP);
        return true;
      });
    });
  }
});

test("device authorize 400 with a grant: grant_kind_unsupported and grant_invalid both reject the grant, with the code and the server's sentence", async () => {
  for (const code of ["grant_kind_unsupported", "grant_invalid"]) {
    await withServer(() => ({ status: 400, body: { code, error: "grant.kind is not supported" } }), async (url) => {
      await assert.rejects(new DeviceAuthClient(url).authorize("raft-computer", ATTACH_GRANT), (err: unknown) => {
        assert.ok(err instanceof DeviceGrantRejectedError, code);
        assert.equal(err.code, code);
        assert.equal(err.serverMessage, "grant.kind is not supported");
        return true;
      });
    });
  }
});

test("loopback authorize: any other 400, with a loopback code, another code or none, falls back to a device code", async () => {
  for (const body of [
    { code: "return_uri_not_allowed", error: "x" },
    { code: "client_name_invalid", error: "x" },
    { error: "Bad request" },
    undefined,
  ]) {
    await withServer(() => ({ status: 400, body }), async (url) => {
      await assert.rejects(new DeviceAuthClient(url).authorizeLoopback("raft-computer", ATTACH_GRANT, LOOPBACK), (err: unknown) => {
        assert.ok(err instanceof DeviceLoopbackRejectedError, JSON.stringify(body));
        return true;
      });
    });
  }
  // Without loopback the same 400 is an ordinary failure, not a fallback.
  await withServer(() => ({ status: 400, body: { code: "client_name_invalid", error: "x" } }), async (url) => {
    await assert.rejects(new DeviceAuthClient(url).authorize("raft-computer", ATTACH_GRANT), (err: unknown) => {
      assert.ok(!(err instanceof DeviceLoopbackRejectedError));
      return true;
    });
  });
});

test("attach 404: no code, unsupported_capability or computer_attach_disabled is disabled; a slug refusal stays server_not_found", async () => {
  const cases: Array<[unknown, string]> = [
    [undefined, "disabled"],
    [{ error: "Not found" }, "disabled"],
    [{ code: "unsupported_capability", error: "This Server does not have this route." }, "disabled"],
    [{ code: "computer_attach_disabled", error: "Computer attach is not enabled" }, "disabled"],
    [{ code: "server_not_found", error: "Server not found" }, "server_not_found"],
    [{ code: "not_found", error: "Not found" }, "error"],
  ];
  for (const [body, expected] of cases) {
    await withServer(() => ({ status: 404, body }), async (url) => {
      const result = await new ComputerAttachClient(url, "token").attach("alpha", "m");
      assert.equal(result.status, expected, JSON.stringify(body));
    });
  }
});

test("adopt-legacy 404: no code, unsupported_capability or computer_adopt_disabled is disabled", async () => {
  const cases: Array<[unknown, string]> = [
    [undefined, "disabled"],
    [{ error: "Not found" }, "disabled"],
    [{ code: "unsupported_capability", error: "x" }, "disabled"],
    [{ code: "computer_adopt_disabled", error: "x" }, "disabled"],
    [{ code: "legacy_machine_not_found", error: "x" }, "legacy_machine_not_found"],
  ];
  for (const [body, expected] of cases) {
    await withServer(() => ({ status: 404, body }), async (url) => {
      const result = await new ComputerAttachClient(url, "token").adoptLegacy("sk_machine_x");
      assert.equal(result.status, expected, JSON.stringify(body));
    });
  }
});

test("a refused migrate token (listed codes, 401 or 410) reads as auth_required on the roster and the adoption", async () => {
  for (const [status, code] of [[401, "migrate_token_invalid"], [410, "migrate_token_expired"], [410, "migrate_token_consumed"]] as const) {
    await withServer(() => ({ status, body: { code, error: "approve again" } }), async (url) => {
      assert.equal((await new LegacyMachinesClient(url, "dvmt_x").list("alpha")).status, "auth_required", code);
      assert.equal((await new ComputerAttachClient(url, "dvmt_x").adoptLegacy("sk_machine_x")).status, "auth_required", code);
    });
  }
});

test("handover accept 409: refused with the Server's sentence, with the code or without it", async () => {
  const sentence = "This Computer can't be handed over to you now.";
  for (const body of [{ code: "handover_not_accepted", error: sentence }, { error: sentence }]) {
    await withServer(() => ({ status: 409, body }), async (url) => {
      const result = await new ComputerSelfClient(url, "sk_computer_x").acceptHandover("dvmt_x");
      assert.deepEqual(result, { status: "refused", error: sentence }, JSON.stringify(body));
    });
  }
  await withServer(() => ({ status: 409 }), async (url) => {
    assert.deepEqual(await new ComputerSelfClient(url, "sk_computer_x").acceptHandover("dvmt_x"), { status: "refused", error: "" });
  });
});
