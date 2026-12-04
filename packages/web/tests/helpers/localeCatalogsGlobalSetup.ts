// Vitest globalSetup (vitest.config.ts), once per run: writes every locale
// catalog to one JSON file for registerLocaleCatalogs.ts. Each test file then
// parses that file instead of importing ~7 MB of catalog modules through
// Vite's module runner, which was most of every file's setup time.
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { DISPLAY_LOCALES } from "@botiverse/raft-shared/src/displayLocales";
import { catalogSourcePath, importCatalog } from "./localeCatalogFiles";
import type { SerializedLocaleCatalogs } from "./localeCatalogFiles";

export default async function setup(project: TestProject): Promise<() => void> {
  const serialized: SerializedLocaleCatalogs = { mtimes: {}, catalogs: {} };
  for (const locale of DISPLAY_LOCALES) {
    // The mtime before the import: an edit racing the import reads as stale.
    serialized.mtimes[locale] = statSync(catalogSourcePath(locale)).mtimeMs;
    serialized.catalogs[locale] = await importCatalog(locale);
  }
  const dir = mkdtempSync(join(tmpdir(), "raft-web-locale-catalogs-"));
  const file = join(dir, "catalogs.json");
  writeFileSync(file, JSON.stringify(serialized));
  project.provide("raftLocaleCatalogsFile", file);
  return () => rmSync(dir, { recursive: true, force: true });
}
