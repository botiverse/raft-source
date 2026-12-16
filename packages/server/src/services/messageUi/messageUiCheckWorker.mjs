// The process that checks one generated view (#proj-chat:#74,
// docs/contracts/message-gen-ui.md). messageUiCheck.ts starts one of these per
// view, with no server secrets in its environment, under Node's permission
// model, a heap limit and a wall-clock deadline, and as `nobody` when the
// server is root. It reads one JSON request on stdin, runs Sprout's
// `selfCheckSprout` (compile, run in QuickJS, sanitize, probe the controls),
// and writes one JSON answer on stdout. Nothing here is trusted by the server:
// it reads the answer as hostile text (messageUiCheck.ts).
//
// Plain JavaScript on purpose: the process starts without a TypeScript
// loader, and imports nothing of the server's.
import { selfCheckSprout, toStaticTreeSnapshot } from "@sprout-build/core";

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

async function main() {
  const request = JSON.parse(await readStdin());
  const result = await selfCheckSprout({
    source: request.source,
    manifest: { hostId: request.hostId, allowImports: false, components: request.components },
    components: request.components,
    resubmitHint: request.resubmitHint,
    probeInteractions: true,
  });
  const snapshot = result.ok && result.frame ? toStaticTreeSnapshot(result.frame) : null;
  const declaration = result.declaration ?? {};
  const answer = {
    ok: result.ok === true,
    rendered: result.rendered === true,
    diagnosticText: typeof result.diagnosticText === "string" ? result.diagnosticText : "",
    codes: result.diagnostics.map((diagnostic) => String(diagnostic.code)),
    sharedKeys: declaration.shared && typeof declaration.shared === "object" ? Object.keys(declaration.shared) : [],
    wakeRules: Array.isArray(declaration.wake) ? declaration.wake.length : 0,
    imports: result.imports.map((entry) => String(entry.specifier)),
    snapshot,
    metrics: { nodes: result.metrics.nodes, maxDepth: result.metrics.maxDepth, renderMs: result.metrics.renderMs },
  };
  process.stdout.write(JSON.stringify(answer), () => process.exit(0));
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error).slice(0, 2000));
  process.exit(1);
});
