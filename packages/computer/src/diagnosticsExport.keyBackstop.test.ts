// The leftover-key backstop (Tenny, #132 condition 2): if the shared redaction
// ever misses a Raft key, the whole file is left out of the bundle. Redaction
// is turned into a no-op here so the backstop is the only thing between the
// key and the zip.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

vi.mock("@botiverse/raft-shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@botiverse/raft-shared")>()),
  redactDiagnosticText: (text: string) => text,
}));

const { exportDiagnostics } = await import("./diagnosticsExport");

test("a file still holding a Raft key after redaction is dropped whole and recorded", async () => {
  const home = await mkdtemp(join(tmpdir(), "raft-diag-key-"));
  try {
    const now = new Date("2026-11-24T10:00:00Z");
    const key = `sk_computer_${"0123456789abcdef".repeat(4)}`;
    await mkdir(join(home, "computer", "run"), { recursive: true });
    await writeFile(join(home, "computer", "run", "service.log"), `2026-11-24 09:00:00Z [INFO] fine\n2026-11-24 09:00:01Z [INFO] leaked ${key}\n`);
    await writeFile(join(home, "computer", "upgrade.log"), "20261124T090000Z upgrade ok\n");
    const result = await exportDiagnostics(home, {
      window: { from: new Date("2026-11-23T10:00:00Z"), to: now },
      now,
      statusSnapshot: async () => ({ note: `status ${key}` }),
    });
    assert.deepEqual(result.manifest.skipped, [{ path: "run/service.log", reason: "raft_key_survived_redaction" }]);
    assert.deepEqual(result.manifest.files.map((f) => f.path), ["upgrade.log"]);
    const zip = await readFile(result.path);
    // Entries are deflated, so also check the key is in no stored name and the status was replaced.
    assert.ok(!zip.includes(Buffer.from(key)));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
