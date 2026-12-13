// Measure the session variables a runtime adds to the environment of a
// command its shell tool runs, and check them against the daemon's list
// (`PROC_RUNTIME_SESSION_ENV`, src/procRuntimeSessionEnv.ts), which
// `raft proc start --restart` keeps out of a saved spec. Run it for the
// bumped runtime on every runtime version bump (docs/runtime/runtime-version-bump.md).
//
//   pnpm measure:runtime-session-env <runtime> [--model <model>] [--timeout <seconds>]
//
// How: run one turn of the runtime through `oar run` (the daemon's launch
// path) with a known environment (HOME, USER, LANG, SHELL, PATH and
// RAFT_MEASURE_MARKER=1, nothing else), ask it to run `env -0 > <file>`
// with its own shell tool, and diff what that command saw against what the
// runtime was given. Only names are printed, never values (a session token
// is among them); the file is deleted afterwards.
//
// Exit 0: every added name is on the runtime's list (or kept on purpose).
// Exit 1: names the list doesn't cover; it prints them and the line to add.
// Exit 2: not measurable here (no CLI to drive, not installed, not signed
// in, the model didn't run the command); it prints why.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RUNTIME_FULL_ACCESS } from "../src/procRuntimeAccess";
import { checkRuntimeSessionEnv, PROC_RUNTIME_SESSION_ENV } from "../src/procRuntimeSessionEnv";

const MARKER = "RAFT_MEASURE_MARKER";
const LIST_FILE = "packages/daemon/src/procRuntimeSessionEnv.ts";

/** Runtimes the daemon hosts in-process: no CLI whose shell tool this script can drive. */
const IN_PROCESS: Readonly<Record<string, string>> = {
  "pi-sdk": "the daemon runs pi's bash tool in-process (drivers/pi.ts PiSdkDriver; piCommandTool.ts spawnHook sets the tool env); its list is from pi-coding-agent's source, check core/tools/bash.js resolveSpawnContext on a pi bump",
  builtin: "the daemon runs pi's bash tool in-process (drivers/pi.ts BuiltInDriver; piCommandTool.ts spawnHook sets the tool env); its list is from pi-coding-agent's source, check core/tools/bash.js resolveSpawnContext on a pi bump",
  "kimi-sdk": "the daemon hosts kimi-code-sdk in-process (drivers/kimi-sdk.ts); its list is from the SDK's bash tool source, check it on a kimi-code-sdk bump",
};

/** What to do when a runtime can't be signed in here. */
const SIGN_IN: Readonly<Record<string, string>> = {
  grok: "a signed-in Grok: `grok login` (or `oar account login grok`), or XAI_API_KEY set",
  cursor: "a signed-in Cursor: `oar account login cursor`, or CURSOR_API_KEY set",
  pi: "a pi provider signed in (`oar account login pi`) or its API key set",
  opencode: "a signed-in provider, or one of OpenCode's free models: --model opencode/big-pickle (see `opencode models`)",
};

interface Options {
  runtime: string;
  model: string | null;
  timeoutMs: number;
}

function usage(message: string): never {
  console.error(`${message}\nUsage: pnpm measure:runtime-session-env <runtime> [--model <model>] [--timeout <seconds>]\nRuntimes: ${Object.keys(RUNTIME_FULL_ACCESS).join(", ")}`);
  process.exit(64);
}

function parseArgs(argv: readonly string[]): Options {
  let runtime: string | null = null;
  let model: string | null = null;
  let timeoutMs = 300_000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--model") model = argv[++i] ?? usage("--model needs a value");
    else if (arg === "--timeout") {
      const seconds = Number(argv[++i]);
      if (!Number.isFinite(seconds) || seconds <= 0) usage("--timeout needs a number of seconds");
      timeoutMs = seconds * 1000;
    } else if (arg.startsWith("-")) usage(`Unknown option ${arg}`);
    else if (runtime === null) runtime = arg;
    else usage(`Unexpected argument ${arg}`);
  }
  if (runtime === null) usage("Name the runtime to measure");
  if (!Object.prototype.hasOwnProperty.call(RUNTIME_FULL_ACCESS, runtime)) usage(`Unknown runtime ${runtime} (not one that can start jobs, procRuntimeAccess.ts)`);
  return { runtime, model, timeoutMs };
}

function notMeasurable(runtime: string, why: string): never {
  console.log(`${runtime}: not measurable here: ${why}`);
  process.exit(2);
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number) {
  return spawnSync(command, args, { env, cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
}

function lastLines(text: string | null | undefined, count: number): string {
  return (text ?? "").trim().split("\n").slice(-count).join(" | ").slice(0, 600);
}

/** `env -0` output: NUL-separated NAME=value records. */
function parseEnv0(text: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const record of text.split("\0")) {
    const eq = record.indexOf("=");
    if (eq > 0) env.set(record.slice(0, eq), record.slice(eq + 1));
  }
  return env;
}

/** Names a login or interactive shell adds to `given` by itself (the user's ~/.profile, ~/.bashrc, ...). */
function shellStartupNames(given: Record<string, string>, cwd: string): Set<string> {
  const names = new Set<string>();
  for (const mode of ["-lc", "-ic"]) {
    const shell = spawnSync(given.SHELL, [mode, "env -0"], { env: given, cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
    for (const name of parseEnv0(shell.stdout ?? "").keys()) if (!Object.prototype.hasOwnProperty.call(given, name)) names.add(name);
  }
  return names;
}

function daemonOarVersion(): string | null {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { dependencies?: Record<string, string> };
    return manifest.dependencies?.["@botiverse/oar"] ?? null;
  } catch {
    return null;
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const { runtime } = options;
  if (Object.prototype.hasOwnProperty.call(IN_PROCESS, runtime)) notMeasurable(runtime, IN_PROCESS[runtime]);

  const given: Record<string, string> = {
    HOME: process.env.HOME ?? "",
    USER: process.env.USER ?? "",
    LANG: process.env.LANG || "C.UTF-8",
    SHELL: process.env.SHELL || "/bin/bash",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    [MARKER]: "1",
  };
  const work = mkdtempSync(path.join(tmpdir(), "raft-measure-env-"));
  // The env file holds the session's values (a token among them): removed on every exit path.
  process.on("exit", () => rmSync(work, { recursive: true, force: true }));
  const oarVersion = run("oar", ["--version"], given, work, 30_000);
  if (oarVersion.error || oarVersion.status !== 0) notMeasurable(runtime, "the oar CLI isn't on PATH (npm i -g @botiverse/oar-cli at the daemon's @botiverse/oar version)");
  const oar = oarVersion.stdout.trim();
  const pinned = daemonOarVersion();
  const installation = run("oar", ["installation", runtime], given, work, 60_000);
  const installed = lastLines(installation.stdout, 1).replace(/\t+/g, " ");
  console.log(`runtime: ${installed || runtime}`);
  console.log(`oar CLI: ${oar}${pinned && pinned !== oar ? ` (the daemon pins @botiverse/oar ${pinned}: install that CLI version to measure the daemon's launch path)` : ""}`);
  if (/\bnot installed\b/.test(installed)) notMeasurable(runtime, `${runtime} isn't installed (oar install ${runtime})`);

  const out = path.join(work, "env.bin");
  const prompt = `Use your shell tool to run exactly this one command, with nothing added, and then stop: env -0 > '${out}'`;
  const args = ["run", ...(options.model ? ["--model", options.model] : []), runtime, prompt];
  const turn = run("oar", args, given, work, options.timeoutMs);
  if (!existsSync(out)) {
    const why = turn.error ? String(turn.error.message) : lastLines(`${turn.stdout}\n${turn.stderr}`, 3);
    const signIn = SIGN_IN[runtime] ? `; needs ${SIGN_IN[runtime]}` : "";
    notMeasurable(runtime, `its shell tool didn't run the command (oar run exited ${turn.status ?? turn.signal}: ${why})${signIn}`);
  }
  const seen = parseEnv0(readFileSync(out, "utf8"));
  if (seen.get(MARKER) !== "1") notMeasurable(runtime, `the command ran without ${MARKER}=1: not a child of the runtime given this environment`);

  const added = [...seen.keys()].filter((name) => !Object.prototype.hasOwnProperty.call(given, name));
  const changed = Object.keys(given).filter((name) => seen.has(name) && seen.get(name) !== given[name]);
  const dropped = Object.keys(given).filter((name) => !seen.has(name));
  const all = checkRuntimeSessionEnv(runtime, added);
  // A runtime whose shell tool runs a login or interactive shell (Codex: bash -lc) also passes on what this
  // machine's shell startup files export: this user's own variables, not the runtime's, so they don't count.
  const startup = shellStartupNames(given, work);
  const fromStartup = all.uncovered.filter((name) => startup.has(name));
  const check = { ...all, uncovered: all.uncovered.filter((name) => !startup.has(name)) };
  const list = PROC_RUNTIME_SESSION_ENV[runtime];
  const listed = list ? [...list.names, ...list.prefixes.map((prefix) => `${prefix}*`)] : [];
  const notSeen = list ? list.names.filter((name) => !seen.has(name)) : [];

  console.log(`added by ${runtime}: ${added.length} names`);
  console.log(`  on its list: ${check.covered.join(", ") || "-"}`);
  console.log(`  kept on purpose (RUNTIME_ADDED_ENV_KEPT): ${check.kept.join(", ") || "-"}`);
  if (fromStartup.length) console.log(`  from this machine's shell startup files (${given.SHELL} -l / -i), not the runtime: ${fromStartup.join(", ")}`);
  console.log(`  NOT COVERED: ${check.uncovered.join(", ") || "-"}`);
  if (changed.length) console.log(`given and changed (kept, values not compared): ${changed.join(", ")}`);
  if (dropped.length) console.log(`given and not passed on: ${dropped.join(", ")}`);
  console.log(`its list: ${list ? listed.join(", ") || "(empty)" : "none (--restart is refused for it)"}`);
  if (notSeen.length) console.log(`listed but not seen this run (from source, or set only in some modes): ${notSeen.join(", ")}`);

  if (check.uncovered.length === 0) {
    console.log(list ? `${runtime}: OK, every session variable it adds is on its list` : `${runtime}: measured, adds nothing outside shell bookkeeping; give it an empty list to allow --restart`);
    process.exit(list ? 0 : 1);
  }
  console.log(`${runtime}: FAIL, ${check.uncovered.length} name(s) not on its list.`);
  console.log(`Add each that names this session (an id, token, socket, pid, per-session path, "inside ${runtime}" marker) to PROC_RUNTIME_SESSION_ENV in ${LIST_FILE}:`);
  if (list) console.log(`  ${runtime}: names: [..., ${check.uncovered.map((name) => JSON.stringify(name)).join(", ")}]`);
  else console.log(`  ${JSON.stringify(runtime)}: { names: [${check.uncovered.map((name) => JSON.stringify(name)).join(", ")}], prefixes: [] },`);
  console.log(`or, if one names no session and has the same value in every session (a terminal/pager/locale default), to RUNTIME_ADDED_ENV_KEPT there, with the reason.`);
  process.exit(1);
}

main();
