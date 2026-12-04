// Production loads every catalog, en included, on demand (see
// src/i18n/messages/index.ts). Tests render any locale synchronously, so every
// test file starts with all catalogs of the shared locale registry registered.
//
// The catalogs come from the JSON localeCatalogsGlobalSetup.ts writes once per
// run (parsing it is far cheaper than importing every catalog module in every
// file). A catalog whose source changed since (an edit under watch mode) is
// imported from source instead, so a file never sees stale copy.
import { readFileSync, statSync } from "node:fs";
import { inject } from "vitest";
import { registerLocaleMessages } from "../../src/i18n/messages";
import type { MessageId } from "../../src/i18n/messages";
import type { Locale } from "../../src/i18n/locale";
import { catalogSourcePath, importCatalog } from "./localeCatalogFiles";
import type { SerializedLocaleCatalogs } from "./localeCatalogFiles";

const serialized = JSON.parse(readFileSync(inject("raftLocaleCatalogsFile"), "utf8")) as SerializedLocaleCatalogs;

for (const [locale, stored] of Object.entries(serialized.catalogs)) {
  const fresh = statSync(catalogSourcePath(locale)).mtimeMs === serialized.mtimes[locale];
  const catalog = fresh ? stored : await importCatalog(locale);
  registerLocaleMessages(locale as Locale, catalog as Partial<Record<MessageId, string>>);
}
