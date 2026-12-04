// The per-file manifest of one npm tarball of the pinned Cursor SDK set
// (cursorSdkPins.ts), in the one canonical form both sides hash:
//
// - scripts/generate-cursor-sdk-pins.ts reads each pinned tarball through
//   StrictTarReader and compiles `manifestSha256` (the sha256 of this form)
//   into the pins next to the tarball's `dist.integrity`;
// - the installer (cursorSdk.ts) builds the same form from the entries the
//   reader reported while it extracted a tarball whose integrity it had just
//   checked, refuses the install when it does not hash to the pinned value,
//   and writes the entries beside the tree;
// - the startup verify reads that file back, refuses it unless every
//   package's entries hash to the pinned `manifestSha256` again, then hashes
//   every file on disk against it.
//
// So the trust anchor is the compiled-in pin: the file on disk only carries
// the per-file values, and a tampered one fails before any file is compared.
// Files only: directories are implied by the paths below them.
import { createHash } from "node:crypto";
import type { ReadTarEntry } from "./strictTar";

/** One file of a package: its path below the package dir (`/`-separated), size, sha256 and whether the archive marked it executable. */
export interface CursorSdkManifestFile {
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
}

/** The files the reader reported, sorted by path (code unit order), directories left out. */
export function manifestFilesFromEntries(entries: readonly ReadTarEntry[]): CursorSdkManifestFile[] {
  const files: CursorSdkManifestFile[] = [];
  for (const entry of entries) {
    if (entry.type !== "file") continue;
    if (entry.sha256 === undefined) throw new Error(`tar entry ${entry.path} has no sha256`);
    files.push({ path: entry.path, size: entry.size, sha256: entry.sha256, executable: entry.executable });
  }
  return sortFiles(files);
}

function sortFiles(files: CursorSdkManifestFile[]): CursorSdkManifestFile[] {
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** `<path>\t<size>\t<sha256>\t<0|1>\n` per file, sorted by path. */
export function canonicalManifest(files: readonly CursorSdkManifestFile[]): string {
  return sortFiles([...files]).map((file) => `${file.path}\t${file.size}\t${file.sha256}\t${file.executable ? 1 : 0}\n`).join("");
}

/** The value a pin's `manifestSha256` holds. */
export function manifestSha256(files: readonly CursorSdkManifestFile[]): string {
  return createHash("sha256").update(canonicalManifest(files)).digest("hex");
}

/** The file written beside the tree: every package's files, keyed by package name. Not trusted on its own (see the top). */
export interface CursorSdkManifestDocument {
  format: 1;
  version: string;
  target: string;
  packages: Record<string, Array<[path: string, size: number, sha256: string, executable: 0 | 1]>>;
}

export function manifestDocument(version: string, target: string, packages: ReadonlyMap<string, readonly CursorSdkManifestFile[]>): CursorSdkManifestDocument {
  const out: CursorSdkManifestDocument["packages"] = {};
  for (const [name, files] of packages) out[name] = files.map((file) => [file.path, file.size, file.sha256, file.executable ? 1 : 0]);
  return { format: 1, version, target, packages: out };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Parses the on-disk document strictly; null for anything else. Shape only:
 * whether its values are the pinned ones is the caller's check
 * (`manifestSha256` against the pin).
 */
export function parseManifestDocument(text: string): Map<string, CursorSdkManifestFile[]> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const doc = raw as Partial<CursorSdkManifestDocument>;
  if (doc.format !== 1 || !doc.packages || typeof doc.packages !== "object") return null;
  const out = new Map<string, CursorSdkManifestFile[]>();
  for (const [name, rows] of Object.entries(doc.packages)) {
    if (!Array.isArray(rows)) return null;
    const files: CursorSdkManifestFile[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 4) return null;
      const [filePath, size, sha256, executable] = row as unknown[];
      if (typeof filePath !== "string" || filePath === "" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
      if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256) || (executable !== 0 && executable !== 1)) return null;
      files.push({ path: filePath, size, sha256, executable: executable === 1 });
    }
    out.set(name, files);
  }
  return out;
}
