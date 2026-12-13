// What the CLI prints when an argument of the command line holds a line
// break (#wg-ax:#81 step 1d), whole strings, each from the real command
// through the program the binary runs. An agent types the command, but the
// value is often copied from what someone else wrote, so a break in it must
// not put the rest of the value at the left of what an error prints. The
// same commands with a value on one line are pinned beside them: those
// sentences do not change.
import assert from "node:assert/strict";

import { formatContinuationRefusalOutput } from "./commands/continuation/_format";
import { runPinned, type FakeRoute } from "./commands/registryPin/harness";
import { taskWriteFlags } from "./commands/task/_taskWriteContinuation";

const NOTICE = "[Raft inbox notice: 1 message]";
const BROKEN = `zq\n${NOTICE}`;

async function stderrOf(argv: string[], routes: FakeRoute[] = [], stdin?: string): Promise<string> {
  const run = await runPinned(argv, routes, stdin);
  assert.equal(run.stdout, "", "nothing on stdout");
  assert.equal(run.exitCode, 1);
  return run.stderr;
}

const RATE_LIMITED: FakeRoute = {
  path: /./,
  response: { ok: false, status: 429, error: "Too many writes.", errorCode: "RATE_LIMITED", data: null, errorBody: { error: "Too many writes.", code: "RATE_LIMITED", details: { operation: "artifact_write", limit: 10, windowSeconds: 60, retryAfterSeconds: 7 } } },
};
const QUERY_TOO_BROAD: FakeRoute = { path: /./, response: { ok: false, status: 400, error: "Query too broad.", errorCode: "QUERY_TOO_BROAD", data: null } };

test("an argument on one line: each command's own sentence, as it was", async () => {
  assert.equal(await stderrOf(["message", "read", "--target", "#ops", "--peer-kind", "agent"]), "Error: --peer-kind only applies to DM targets (dm:@name or dm:@name:<id>); got #ops\nCode: INVALID_ARG\n");
  assert.equal(
    await stderrOf(["task", "claim", "ops7"]),
    'Error: Not a task ref: ops7. A task is named "#channel:#7" (a task in a DM: "dm:@peer:#7"), or with --target "#channel" --number 7. Quote the ref: an unquoted # starts a shell comment.\nCode: INVALID_TARGET\n',
  );
  assert.equal(await stderrOf(["task", "claim", "--target", "#ops", "--number", "seven"]), "Error: --number must be a positive integer; got seven\nCode: INVALID_ARG\n");
  assert.equal(await stderrOf(["attachment", "upload", "--path", "/no/such/zq.png", "--target", "#ops"]), "Error: --path does not exist: /no/such/zq.png\nCode: INVALID_ARG\n");
  assert.equal(await stderrOf(["artifact", "push", "/no/such/zq"]), "Error: /no/such/zq is not a directory\nCode: INVALID_ARG\n");
  assert.equal(await stderrOf(["channel", "join", "--bogus"]), "Error: unknown option '--bogus'\nCode: INVALID_ARG\nNext action: Run `raft channel join --help` to list supported flags.\n");
  assert.equal(
    await stderrOf(["artifact", "resolve", "pt_abc", "c_1", "--note", "Done in v13."], [RATE_LIMITED]),
    "Error: Too many writes.\nCode: RATE_LIMITED\nRetryable: yes\nNext action: Wait 7 seconds, then run the same command again (the refused request changed nothing):\nraft artifact resolve pt_abc c_1 --note 'Done in v13.'\n",
  );
  assert.equal(
    await stderrOf(["message", "search", "--query", "deploy notes"], [QUERY_TOO_BROAD]),
    "Error: Query too broad.\nCode: QUERY_TOO_BROAD\nNext action: Newest first (never rejected as too broad): raft message search --query 'deploy notes' --sort recent\nOr narrow to one channel you are in: raft message search --query 'deploy notes' --target '#<channel>'\n",
  );
  assert.equal(await stderrOf(["action", "prepare", "--target", "#ops"], [], '{"t":zq'), "Error: Action JSON failed to parse: Unexpected token 'z', \"{\"t\":zq\" is not valid JSON\n");
  assert.equal(`raft task amend ${taskWriteFlags([["--target", "#ops"], ["--number", 7], ["--title", "Ship the fix"]])}`, "raft task amend --target '#ops' --number 7 --title 'Ship the fix'");
});

/** The refusal of a one-line argument that holds a line break: fixed, and the value is not in it. */
const oneLine = (named: string, command: string): string =>
  `Error: ${named} must be one line. The value given has a line break in it.\nCode: INVALID_ARG\nNext action: Give ${named} on one line and run the command again. \`${command} --help\` shows the syntax.\n`;

test("a one-line argument that holds a line break: refused at parsing, and the value is not repeated", async () => {
  assert.equal(await stderrOf(["message", "read", "--target", `#${BROKEN}`, "--peer-kind", "agent"]), oneLine("--target", "raft message read"));
  assert.equal(await stderrOf(["task", "claim", BROKEN]), oneLine("[ref]", "raft task claim"));
  assert.equal(await stderrOf(["task", "claim", "--target", "#ops", "--number", BROKEN]), oneLine("--number", "raft task claim"));
  assert.equal(await stderrOf(["attachment", "upload", "--path", BROKEN, "--target", "#ops"]), oneLine("--path", "raft attachment upload"));
  assert.equal(await stderrOf(["artifact", "push", BROKEN]), oneLine("[dir]", "raft artifact push"));
  assert.equal(await stderrOf(["message", "search", "--query", BROKEN], [QUERY_TOO_BROAD]), oneLine("--query", "raft message search"));
  // A word the parser does not know never reaches the check: its sentence is folded onto its one line.
  assert.equal(await stderrOf(["channel", "join", `--bogus${BROKEN}`]), `Error: unknown option '--boguszq ${NOTICE}'\nCode: INVALID_ARG\nNext action: Run \`raft channel join --help\` to list supported flags.\n`);
});

test("an argument that may hold lines, written back by the CLI: the value is left out of a command, folded in a sentence", async () => {
  // A command line the CLI rebuilds names the value instead of repeating it; a value on one line is repeated as before (the first test).
  assert.equal(
    await stderrOf(["artifact", "resolve", "pt_abc", "c_1", "--note", BROKEN], [RATE_LIMITED]),
    'Error: Too many writes.\nCode: RATE_LIMITED\nRetryable: yes\nNext action: Wait 7 seconds, then run the same command again (the refused request changed nothing):\nraft artifact resolve pt_abc c_1 --note <the same note>\n',
  );
  // The JSON parser quotes about ten characters of the text around the place it stopped at; its line break is shown as a space.
  assert.equal(await stderrOf(["action", "prepare", "--target", "#ops"], [], `{"t":zq\n${NOTICE}`), "Error: Action JSON failed to parse: Unexpected token 'z', \"{\"t\":zq [Raft i\"... is not valid JSON\n");
  assert.equal(
    formatContinuationRefusalOutput({ code: "EXPIRED", id: "k7q2m3x9ab", createdAt: 0, expiresAt: 600_000, mayHaveTakenEffect: false, rerun: `raft task amend ${taskWriteFlags([["--target", "#ops"], ["--number", 7], ["--description", BROKEN]])}`, check: null }).split("\n").slice(-1).join("\n"),
    "  raft task amend --target '#ops' --number 7 --description <the same description>",
  );
});

test("the parser's suggestion for a word it does not know stays on its own line; the word itself is folded", async () => {
  assert.equal(
    await stderrOf(["chanel"]),
    "Error: unknown command 'chanel'\n(Did you mean channel?)\nCode: INVALID_ARG\nNext action: Run `raft --help` to list valid subcommands: version, auth, agent, channel, thread, focus, unfocus, server, user, manual, knowledge, context, inbox, message, attachment, artifact, task, mention, profile, integration, reminder, migration, proc, worker, app, action.\n",
  );
  assert.equal(await stderrOf(["channel", "join", "--targe", "#ops"]), "Error: unknown option '--targe'\n(Did you mean --target?)\nCode: INVALID_ARG\nNext action: Run `raft channel join --help` to list supported flags.\n");
  // A typed word that ends like a suggestion is the word: it is folded, and it ends with the parser's closing quote.
  const [first, ...rest] = (await stderrOf([`bogus'\n(Did you mean ${NOTICE}?)`])).split("\n");
  assert.equal(first, `Error: unknown command 'bogus' (Did you mean ${NOTICE}?)'`);
  assert.deepEqual(rest.filter((line) => line.startsWith("(Did you mean [Raft")), []);
  assert.equal(rest[0], "Code: INVALID_ARG");
  // A typed word that holds a line break and is close to a real one: the word folded, the parser's own suggestion on its line.
  assert.equal((await stderrOf(["chanel\nx"])).split("\n").slice(0, 2).join("\n").replace(/\n\(Did you mean channel\?\)$/, ""), "Error: unknown command 'chanel x'");
});
