#!/usr/bin/env node
// Smoke-run a darwin-x64 SEA binary on an Apple Silicon host under Rosetta 2.
//
// build.mjs smoke-runs only a binary of the host's own arch (smokeNativeBinary
// returns early on a foreign arch). The STAGING workflow
// (publish-computer-staging-sea.yml) builds darwin-x64 on an arm64 macos-15
// runner, so it runs this script after build.mjs to make the same assertions
// through Rosetta. The formal release (publish-computer-sea.yml) does not use
// it: there darwin-x64 is built and smoke-run natively on Intel.
//
// Keep the checks in step with smokeNativeBinary and assertAgentCliFootprint
// in build.mjs.
//
// Usage: node smoke-rosetta.mjs --binary <path> --version <expected version>

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPUTER_ROOT = resolve(HERE, "..", "..");
const DAEMON_ROOT = resolve(COMPUTER_ROOT, "..", "daemon");
const CLI_ROOT = resolve(COMPUTER_ROOT, "..", "cli");

// build.mjs AGENT_CLI_MAX_RSS_MIB.
const AGENT_CLI_MAX_RSS_MIB = 110;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad argument: ${key}`);
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

function fail(message) {
  throw new Error(`Rosetta smoke failed: ${message}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const binary = resolve(args.binary ?? fail("--binary is required"));
  const version = args.version ?? fail("--version is required");
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    fail(`must run on darwin-arm64 (this host is ${process.platform}-${process.arch})`);
  }
  const archs = spawnSync("lipo", ["-archs", binary], { encoding: "utf8" });
  if (archs.status !== 0 || archs.stdout.trim() !== "x86_64") {
    fail(`${binary} is not an x86_64-only Mach-O: ${archs.stdout || archs.stderr}`);
  }

  const daemonVersion = JSON.parse(readFileSync(join(DAEMON_ROOT, "package.json"), "utf8")).version;
  const cliVersion = JSON.parse(readFileSync(join(CLI_ROOT, "package.json"), "utf8")).version;
  const smokeHome = mkdtempSync(join(tmpdir(), "raft-rosetta-smoke-"));
  const smokeEnv = { RAFT_HOME: smokeHome, SLOCK_HOME: smokeHome };
  // `arch -x86_64` makes the translation explicit (and fails if Rosetta is
  // missing). Timeouts are build.mjs's: none for the two version reads, 15 s
  // for OAuth, 30 s for the rest.
  const run = (argv, opts = {}) =>
    spawnSync("/usr/bin/arch", ["-x86_64", binary, ...argv], {
      encoding: "utf8",
      env: smokeEnv,
      ...opts,
    });
  const why = (r) => `${r.status ?? r.signal}: ${r.stderr || r.stdout || r.error}`;

  try {
    const v = run(["--version"]);
    if (v.status !== 0) fail(`--version exited ${why(v)}`);
    const actual = String(v.stdout).trim().split(/\s+/)[0]?.replace(/^v/, "");
    if (actual !== version) fail(`--version mismatch: got ${actual || "<empty>"}, expected ${version}`);
    console.log(`[rosetta] --version → ${actual}`);

    const bv = run(["__build-versions"]);
    if (bv.status !== 0) fail(`__build-versions exited ${why(bv)}`);
    let reported;
    try {
      reported = JSON.parse(String(bv.stdout));
    } catch {
      fail(`__build-versions returned invalid JSON: ${bv.stdout}`);
    }
    const expected = { cliVersion, computerVersion: version, daemonVersion };
    const fields = reported && typeof reported === "object" && !Array.isArray(reported) ? Object.keys(reported).sort() : [];
    if (JSON.stringify(fields) !== JSON.stringify(Object.keys(expected).sort())) {
      fail(`__build-versions must report exactly ${Object.keys(expected).sort().join(", ")}; got ${fields.join(", ") || "<no fields>"}`);
    }
    for (const [field, want] of Object.entries(expected)) {
      const value = reported[field];
      if (typeof value !== "string" || value.length === 0 || value === "unknown" || /^0\.0\.0(?:$|-)/.test(value)) {
        fail(`version identity ${field} is missing or placeholder: ${JSON.stringify(value)}`);
      }
      if (value !== want) fail(`version identity ${field} mismatch: got ${JSON.stringify(value)}, expected ${JSON.stringify(want)}`);
    }
    console.log(`[rosetta] __build-versions → ${JSON.stringify(reported)}`);

    for (const [cmd, ok, timeout] of [
      ["__verify-bundled-oauth", "oauth-bundle-ok", 15_000],
      ["__verify-bundled-kimi", "kimi-bundle-ok", 30_000],
      ["__verify-bundled-bedrock", "bedrock-bundle-ok", 30_000],
      ["__verify-bundled-oar", "oar-bundle-ok", 30_000],
    ]) {
      const r = run([cmd], { timeout });
      if (r.status !== 0 || r.stdout.trim() !== ok) fail(`${cmd} exited ${why(r)}`);
      console.log(`[rosetta] ${cmd} → ${ok}`);
    }

    const restore = run(["__restore-context-view"], {
      timeout: 30_000,
      input: JSON.stringify({
        runtime: "claude",
        file: join(tmpdir(), "raft-native-smoke-no-such-session.jsonl"),
        allowedRoots: [tmpdir()],
        offset: 0,
        messageId: "smoke",
        sessionId: "smoke",
        maxBytes: 1024,
      }),
      env: { ...smokeEnv, NODE_OPTIONS: "--max-old-space-size=512" },
    });
    const [header, body] = (restore.stdout ?? "").split("\n");
    const heapLimit = /"child_heap_limit_mb":(\d+)/.exec(header ?? "")?.[1];
    if (
      restore.status !== 0
      || body !== JSON.stringify({ ok: false, reason: "not_found" })
      || !header?.includes('"outcome":"not_found"')
      || !(Number(heapLimit) >= 512 && Number(heapLimit) <= 1024)
    ) {
      fail(`__restore-context-view exited ${why(restore)}`);
    }
    console.log(`[rosetta] context view restore child answered, heap limit ${heapLimit} MB`);

    const cli = run(["__cli", "--version"], { timeout: 30_000 });
    const cliReported = String(cli.stdout ?? "").trim();
    if (cli.status !== 0 || !cliReported.endsWith(cliVersion)) fail(`__cli --version exited ${why(cli)}`);
    console.log(`[rosetta] __cli --version → ${cliReported}`);

    // Peak RSS of one agent `raft` call. An x86_64-only binary spawned
    // directly on arm64 runs under Rosetta, so this measures the translated
    // process the same way build.mjs measures a native one (87-88 MiB under
    // Rosetta on macos-15 in the #wg-cost:#62 probe, same budget).
    const probe = [
      "import resource, subprocess, sys, time",
      "t = time.time()",
      "r = subprocess.run([sys.argv[1], '__cli', '--version'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
      "u = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss",
      "print(r.returncode, int(u / 1024 / 1024), round(time.time() - t, 2))",
    ].join("\n");
    const fp = spawnSync("python3", ["-c", probe, binary], { encoding: "utf8", env: { ...smokeEnv, PATH: process.env.PATH } });
    if (fp.error || fp.status !== 0) {
      console.log(`[rosetta] agent CLI footprint not measured (python3 unavailable: ${fp.error?.message ?? fp.stderr})`);
    } else {
      const [code, rssMiB, seconds] = String(fp.stdout).trim().split(/\s+/).map(Number);
      console.log(`[rosetta] agent CLI footprint: ${rssMiB} MiB peak RSS, ${seconds}s (budget ${AGENT_CLI_MAX_RSS_MIB} MiB)`);
      if (code !== 0) fail(`footprint probe: __cli --version exited ${code}`);
      if (!(rssMiB <= AGENT_CLI_MAX_RSS_MIB)) fail(`agent CLI footprint ${rssMiB} MiB exceeds the ${AGENT_CLI_MAX_RSS_MIB} MiB budget`);
    }
  } finally {
    rmSync(smokeHome, { recursive: true, force: true });
  }
  console.log(`[rosetta] ${binary}: all smoke checks passed`);
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
