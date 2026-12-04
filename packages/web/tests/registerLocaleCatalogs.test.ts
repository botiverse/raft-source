import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { inject } from "vitest";
import { DISPLAY_LOCALES } from "@botiverse/raft-shared/src/displayLocales";
import { isLocaleMessagesComplete, mergedMessages } from "../src/i18n/messages";
import { catalogSourcePath, importCatalog } from "./helpers/localeCatalogFiles";
import type { SerializedLocaleCatalogs } from "./helpers/localeCatalogFiles";

// tests/helpers/registerLocaleCatalogs.ts registers each test file's catalogs
// from the JSON localeCatalogsGlobalSetup.ts writes once per run, not from the
// catalog modules: what a file sees must be exactly what the modules export.

test("the per-run catalog JSON holds every display locale's catalog exactly as its module exports it", async () => {
  const serialized = JSON.parse(readFileSync(inject("raftLocaleCatalogsFile"), "utf8")) as SerializedLocaleCatalogs;
  assert.deepEqual(Object.keys(serialized.catalogs).sort(), [...DISPLAY_LOCALES].sort());
  for (const locale of DISPLAY_LOCALES) {
    // A catalog edited since the run began (watch mode) is not read from the JSON.
    if (statSync(catalogSourcePath(locale)).mtimeMs !== serialized.mtimes[locale]) continue;
    assert.deepEqual(serialized.catalogs[locale], await importCatalog(locale), locale);
  }
});

test("the setup registers each catalog whole and current: a complete locale reads exactly its module's catalog", async () => {
  for (const locale of ["en", "zh-cn"] as const) {
    assert.equal(isLocaleMessagesComplete(locale), true, locale);
    assert.deepEqual(mergedMessages(locale), await importCatalog(locale), locale);
  }
});
