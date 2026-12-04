// What localeCatalogsGlobalSetup.ts hands every test file's
// registerLocaleCatalogs.ts: the path of one JSON file holding every locale
// catalog, and each catalog source's mtime when it was written.
import { fileURLToPath } from "node:url";

declare module "vitest" {
  export interface ProvidedContext {
    /** Absolute path of the SerializedLocaleCatalogs JSON written for this run. */
    raftLocaleCatalogsFile: string;
  }
}

export interface SerializedLocaleCatalogs {
  /** Each catalog source file's mtime (ms) when serialized. */
  mtimes: Record<string, number>;
  /** Each locale's catalog, as its module exports it: message id -> ICU message. */
  catalogs: Record<string, Record<string, string>>;
}

/** The source file of one locale's catalog, src/i18n/messages/<locale>.ts. */
export function catalogSourcePath(locale: string): string {
  return fileURLToPath(new URL(`../../src/i18n/messages/${locale}.ts`, import.meta.url));
}

/** One locale's catalog, imported from its source module (its one export). */
export async function importCatalog(locale: string): Promise<Record<string, string>> {
  const module = await import(`../../src/i18n/messages/${locale}.ts`) as Record<string, Record<string, string>>;
  const [catalog] = Object.values(module);
  return catalog;
}
