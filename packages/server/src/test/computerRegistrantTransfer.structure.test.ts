import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Moving a machine's registrant (machines.user_id) has one way in (#599 PR B, B3; Tenny's condition 1):
// POST /internal/computer/handover/accept → acceptComputerHandover → its transaction (acceptInTransaction) →
// transferMachineRegistrantForHandover. Scans every package's src (not tests or src/test support): nothing else may import the
// transfer module (by any name, or as a namespace), name the function, or call acceptComputerHandover.

const serverSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packagesRoot = path.resolve(serverSrc, "..", "..");
const TRANSFER_MODULE = "server/src/services/computerRegistrantTransfer.ts";
const HANDOVER_SERVICE = "server/src/services/computerHandoverService.ts";
const ACCEPT_ROUTE = "server/src/routes/internalComputer.ts";

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const fullPath = path.join(dir, entry.name);
    // Test support (src/test: fixtures, harnesses) is not product code.
    if (entry.isDirectory()) return ["node_modules", "dist", "test", "tests"].includes(entry.name) ? [] : listSourceFiles(fullPath);
    if (!entry.isFile() || !/\.(ts|tsx|mts|js|mjs)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name)) return [];
    return [fullPath];
  }));
  return files.flat();
}

async function everyPackageSource(): Promise<Array<{ file: string; source: string }>> {
  const packages = await readdir(packagesRoot, { withFileTypes: true });
  const out: Array<{ file: string; source: string }> = [];
  for (const pkg of packages) {
    if (!pkg.isDirectory()) continue;
    const src = path.join(packagesRoot, pkg.name, "src");
    let files: string[];
    try {
      files = await listSourceFiles(src);
    } catch {
      continue;
    }
    for (const file of files) {
      out.push({ file: path.relative(packagesRoot, file).split(path.sep).join("/"), source: stripComments(await readFile(file, "utf8")) });
    }
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** The text of `async function <name>(` up to the next top-level declaration. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:export |async function |function |const |class )/);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Every `import`/`export … from` / dynamic import / require of a module whose path ends in `name`. */
function importsOf(source: string, name: string): string[] {
  const re = new RegExp(`(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)["'][^"']*${name}(?:\\.[jt]s)?["']`, "g");
  return [...source.matchAll(re)].map((match) => match[0]);
}

test("only acceptComputerHandover's transaction reaches the registrant transfer, by any name", async () => {
  const sources = await everyPackageSource();
  assert.ok(sources.some((entry) => entry.file === TRANSFER_MODULE), "the scan sees the server's sources");
  const importing = sources.filter((entry) => importsOf(entry.source, "computerRegistrantTransfer").length > 0).map((entry) => entry.file);
  assert.deepEqual(importing, [HANDOVER_SERVICE], "only the handover service imports the transfer module (a new importer needs Tenny's review)");
  const naming = sources.filter((entry) => entry.source.includes("transferMachineRegistrantForHandover")).map((entry) => entry.file).sort();
  assert.deepEqual(naming, [HANDOVER_SERVICE, TRANSFER_MODULE].sort());

  const service = sources.find((entry) => entry.file === HANDOVER_SERVICE)!.source;
  // Its import of the module names the function itself, not an alias.
  assert.doesNotMatch(service, /transferMachineRegistrantForHandover\s+as\s+/, "no renamed import");
  assert.equal([...service.matchAll(/transferMachineRegistrantForHandover\(/g)].length, 1, "called once");
  assert.ok(functionBody(service, "acceptInTransaction").includes("transferMachineRegistrantForHandover("), "inside the accept transaction");
  assert.equal([...service.matchAll(/acceptInTransaction\(/g)].length, 2, "acceptInTransaction: its definition and one call");
  assert.ok(functionBody(service, "acceptComputerHandover").includes("acceptInTransaction("), "called from acceptComputerHandover");
});

test("the owner service's handover move is called by the registrant transfer only", async () => {
  const sources = await everyPackageSource();
  const naming = sources.filter((entry) => entry.source.includes("moveComputerOwnerForHandover")).map((entry) => entry.file).sort();
  assert.deepEqual(naming, ["server/src/services/computerOwnerService.ts", TRANSFER_MODULE].sort());
  const transfer = sources.find((entry) => entry.file === TRANSFER_MODULE)!.source;
  assert.doesNotMatch(transfer, /moveComputerOwnerForHandover\s+as\s+/, "no renamed import");
  assert.equal([...transfer.matchAll(/moveComputerOwnerForHandover\(/g)].length, 1, "called once");
});

test("acceptComputerHandover is called from the accept route only", async () => {
  const sources = await everyPackageSource();
  const naming = sources.filter((entry) => entry.source.includes("acceptComputerHandover")).map((entry) => entry.file).sort();
  assert.deepEqual(naming, [ACCEPT_ROUTE, HANDOVER_SERVICE].sort());
  // Nothing reaches it through a namespace or a renamed import of the service either.
  for (const entry of sources) {
    for (const statement of importsOf(entry.source, "computerHandoverService")) {
      const start = entry.source.indexOf(statement);
      const head = entry.source.slice(Math.max(0, entry.source.lastIndexOf("import", start)), start + statement.length);
      assert.doesNotMatch(head, /import\s+\*\s+as/, `${entry.file}: no namespace import of the handover service`);
      assert.doesNotMatch(head, /acceptComputerHandover\s+as\s+/, `${entry.file}: no renamed import of acceptComputerHandover`);
    }
  }
  const route = sources.find((entry) => entry.file === ACCEPT_ROUTE)!.source;
  assert.equal([...route.matchAll(/acceptComputerHandover\(/g)].length, 1, "one call");
  const handler = route.slice(route.indexOf('internalComputerRouter.post("/handover/accept"'));
  assert.ok(handler.length > 0 && handler.slice(0, handler.indexOf("\n});")).includes("acceptComputerHandover("), "inside the accept route's handler");
});
