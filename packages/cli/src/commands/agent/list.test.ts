/**
 * `raft agent list` is retired (#wg-device-auth:#1): it no longer signs the
 * person in with a plain (grantless) device login. It sends nothing and
 * fails with the next step: `raft agent login start` without `--agent`.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";

import { Command } from "commander";

import type { CliIo } from "../../core/io";
import { describeAgentListRetired, registerAgentListCommand } from "./list";

test("describeAgentListRetired names the exact login start step for the server", () => {
  const { message, suggestedNextAction } = describeAgentListRetired("https://raft.example");
  assert.match(message, /no longer signs in or lists agents/);
  assert.match(suggestedNextAction, /^Run `raft agent login start --server https:\/\/raft\.example` \(no --agent\)/);
  assert.match(suggestedNextAction, /raft agent login wait/);
  assert.match(describeAgentListRetired(undefined).suggestedNextAction, /--server <serverUrl>/);
});

test("raft agent list --server sends no request (no device login) and fails with the login start step", async () => {
  let requests = 0;
  const server = createServer((_req, res) => { requests += 1; res.writeHead(500).end("{}"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  onTestFinished(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));

  const stderr: string[] = [];
  const io: CliIo = {
    stdout: { write: () => true },
    stderr: { write: (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; } },
  };
  const program = new Command();
  program.exitOverride();
  registerAgentListCommand(program.command("agent"), { io });
  let error: unknown = null;
  try {
    await program.parseAsync(["agent", "list", "--server", serverUrl, "--client-name", "old-guide"], { from: "user" });
  } catch (err) {
    error = err;
  }
  assert.ok(error, "the command fails");
  assert.equal(requests, 0, "nothing is sent to the server");
  assert.match(stderr.join(""), new RegExp(`raft agent login start --server ${serverUrl.replace(/[.]/g, "\\.")}`));
});
