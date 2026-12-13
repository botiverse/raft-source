// The app's startup chunk grouping (Rolldown codeSplitting groups), shared by
// the web build (vite.config.ts) and Raft Desktop's renderer build
// (apps/desktop/frontend/vite.config.ts): both bundle this app from its own
// entry. Moved here unchanged from vite.config.ts.
import type { Plugin, Rolldown } from "vite";

// Match a module id that belongs to one of the named npm packages (pnpm layout
// nests them as .../node_modules/<name>/...).
export const NODE_MODULES = /[\\/]node_modules[\\/]/;

export function vendorPackages(names: string[]): RegExp {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  return new RegExp(`[\\\\/]node_modules[\\\\/](?:${escaped.join("|")})[\\\\/]`);
}
// ricons is the design system's own icons, moved out of raft-ui in 0.95: it
// stays in raft-ui's chunk, so a ricons release renames only that one.
export const RAFT_UI = vendorPackages(["@botiverse/raft-ui", "@botiverse/ricons"]);
// Packages split out of vendor-startup so a small change in one of them does
// not rename the whole 750 KB chunk: the minifier renumbers every identifier
// in a chunk when any module in it changes. v1.21.61 -> v1.21.62 changed only
// lucide-react (+2.9 KB, new icons) and @base-ui/react (-1 KB, after a raft-ui
// upgrade), yet all of vendor-startup got a new name (task #164).
export const ICONS = vendorPackages(["lucide-react", "@pika-lab/icons"]);
export const BASE_UI = /[\\/]node_modules[\\/]@base-ui[\\/]/;
// The two largest of the rest (zod 182 KB, axios 112 KB rendered). A chunk's
// module order follows execution order, so when the app's import order moves
// one library past another, every identifier after it is renumbered: with only
// icons and Base UI split out, vendor-startup kept identical bytes from
// v1.21.61 to v1.21.62 but zustand moved before axios, and the file still got
// a new name. Two groups, not four, so the first screen stays within Raft
// Desktop's bundle-size gate (baseline 9 files + 2; Tenny, task #164).
export const ZOD = vendorPackages(["zod"]);
export const AXIOS = vendorPackages(["axios"]);

// The app's own startup code that changes about once a week, not once a
// release: the small workspace packages (sync-core, runtime-form with its
// released forms) and generated data (the Pi model catalog, pinyin, reaction
// sprites, pixel avatars). Measured over 1,400 staging commits (2026-11-11),
// none of it changed in 99% of 20-commit windows, while every folder of the
// web app and packages/shared changed in nearly all of them. Each of these
// imports nothing from the app, so the group takes no app module with it (a
// group also takes the dependencies of what it captures).
export const APP_STABLE = /[\\/]packages[\\/](?:sync-core|runtime-form)[\\/]|\.generated\.ts$|[\\/]packages[\\/]web[\\/]src[\\/]generated[\\/]|[\\/]packages[\\/]shared[\\/](?:src[\\/]generated|assets)[\\/]/;

// Modules the entry loads at startup, computed once per build. Rolldown 1.2
// emits such a module as its own common chunk whenever a lazy route also
// imports it, even though the entry has already loaded it
// (rolldown/rolldown#10731), which turned the first paint into ~100 requests.
// Grouping this closure restores what Rollup produced: the entry plus a few files.
//
// The import graph is not tree-shaken, so a plain walk would pass through
// re-export barrels (e.g. @botiverse/raft-shared -> @botiverse/raft-sync-core)
// and pull lazy-only modules such as the Activity runtime into startup. A
// barrel's re-export edge is followed only when its target is itself a barrel
// or declares (not merely re-exports) a name that some startup module imports.
//
// A bundled library's barrel has the same meaning in another form: raft-ui's
// dist/index.mjs and dist/wip.mjs are `import { a, b as c } from "./x";` lines
// and one `export { a, c };`. Read as a plain module, every component behind
// them joined the startup closure, so vendor-raft-ui carried each raft-ui part
// any lazy page uses (FitToolbar, SelectionToolbar, Lightbox...).
const REEXPORT_STATEMENT = /^export\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+["'][^"']+["'];?$/;
const NAMED_IMPORT = /import\s*(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']/g;
const NAMESPACE_IMPORT = /import\s*(?:[\w$]+\s*,\s*)?\*\s*as\s/;

const SIDE_EFFECT_IMPORT_STATEMENT = /^import\s*["'](\.[^"']*)["']$/;
const LOCAL_EXPORT_STATEMENT = /^export\s*\{([^}]*)\}$/;

function barrelStatements(code: string): string[] {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\{[^}]*\}/g, (block) => block.replace(/\s+/g, " "))
    .split(/;\s*|\n/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

interface ImportExportBarrel {
  /** Exported name -> { spec: relative specifier, source: exported name in that module }. */
  sources: Map<string, { spec: string; source: string }>;
  /** Relative specifiers of its side-effect imports (`import "./lib/drag-escape.mjs"`), always followed. */
  sideEffectImports: string[];
}

/** An `import { ... } from; export { ... }` barrel (a bundler's output), or null for any other module. */
function importExportBarrel(code: string | null): ImportExportBarrel | null {
  if (!code) return null;
  const imported = new Map<string, { spec: string; source: string }>();
  const exported = new Map<string, string>();
  const sideEffectImports: string[] = [];
  for (const statement of barrelStatements(code)) {
    const importList = /^import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']$/.exec(statement);
    const sideEffect = SIDE_EFFECT_IMPORT_STATEMENT.exec(statement);
    const exportList = LOCAL_EXPORT_STATEMENT.exec(statement);
    if (sideEffect) {
      sideEffectImports.push(sideEffect[1]);
      continue;
    }
    if (importList) {
      const spec = importList[2];
      for (const part of importList[1].split(",")) {
        const [name, alias = name] = part.trim().split(/\s+as\s+/);
        if (name) imported.set(alias, { spec, source: name });
      }
      continue;
    }
    if (!exportList) return null;
    for (const part of exportList[1].split(",")) {
      const [name, alias = name] = part.trim().split(/\s+as\s+/);
      if (name) exported.set(alias, name);
    }
  }
  if (exported.size === 0) return null;
  const sources = new Map<string, { spec: string; source: string }>();
  for (const [name, local] of exported) {
    const entry = imported.get(local);
    if (entry !== undefined) sources.set(name, entry);
  }
  return { sources, sideEffectImports };
}

/** Side-effect imports in a pure `export ... from` barrel (e.g. raft-ui's `import "./lib/drag-escape.mjs"; export * from "./index-exports.mjs";`), or null if not one. */
function reexportBarrelSideEffects(code: string | null): string[] | null {
  if (!code) return null;
  const statements = barrelStatements(code);
  if (statements.length === 0) return null;
  const sideEffectImports: string[] = [];
  let hasReexport = false;
  for (const statement of statements) {
    if (REEXPORT_STATEMENT.test(statement)) {
      hasReexport = true;
      continue;
    }
    const sideEffect = SIDE_EFFECT_IMPORT_STATEMENT.exec(statement);
    if (sideEffect) {
      sideEffectImports.push(sideEffect[1]);
      continue;
    }
    return null;
  }
  return hasReexport ? sideEffectImports : null;
}

function isReexportBarrel(code: string | null): boolean {
  if (!code) return false;
  if (reexportBarrelSideEffects(code) !== null) return true;
  return importExportBarrel(code) !== null;
}

const MODULE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

/** Whether `target` is the module the relative specifier `spec` in module `from` names (ids use forward slashes). */
function resolvesTo(from: string, spec: string, target: string): boolean {
  if (!spec.startsWith(".")) return false;
  const parts = from.split("/").slice(0, -1);
  for (const segment of spec.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  const base = parts.join("/");
  return MODULE_EXTENSIONS.some((ext) => base + ext === target);
}

type PureReexportEdge =
  | { kind: "star"; spec: string }
  | { kind: "namespace"; spec: string; alias: string }
  | { kind: "named"; spec: string; bindings: Array<[local: string, exported: string]> };

interface WorkspaceReexportInfo {
  importedSpecs: Set<string>;
  reexports: PureReexportEdge[];
}

const HAS_REEXPORT_FROM = /\bexport\s*(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*["']/;
const STATIC_IMPORT_SPEC = /\bimport\s+(?!type\b)(?:\*\s*as\s+[\w$]+|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\*\s*as\s+[\w$]+|\{[^}]*\}))?)\s*from\s*["']([^"']+)["']/g;
const SIDE_EFFECT_SPEC = /(?:^|[;\n])\s*import\s*["']([^"']+)["']/g;
const REEXPORT_STAR_SPEC = /\bexport\s*\*\s*from\s*["']([^"']+)["']/g;
const REEXPORT_NS_SPEC = /\bexport\s*\*\s*as\s+([\w$]+)\s+from\s*["']([^"']+)["']/g;
const REEXPORT_NAMED_SPEC = /\bexport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
const NO_REEXPORTS: WorkspaceReexportInfo = { importedSpecs: new Set(), reexports: [] };

function parseWorkspaceReexports(code: string): WorkspaceReexportInfo {
  if (!HAS_REEXPORT_FROM.test(code)) return NO_REEXPORTS;
  const clean = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const importedSpecs = new Set<string>();
  for (const [, spec] of clean.matchAll(STATIC_IMPORT_SPEC)) importedSpecs.add(spec);
  for (const [, spec] of clean.matchAll(SIDE_EFFECT_SPEC)) importedSpecs.add(spec);
  const reexports: PureReexportEdge[] = [];
  for (const [, spec] of clean.matchAll(REEXPORT_STAR_SPEC)) reexports.push({ kind: "star", spec });
  for (const [, alias, spec] of clean.matchAll(REEXPORT_NS_SPEC)) reexports.push({ kind: "namespace", spec, alias });
  for (const [, list, spec] of clean.matchAll(REEXPORT_NAMED_SPEC)) {
    const bindings: Array<[string, string]> = [];
    for (const part of list.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const [local, exported = local] = trimmed.split(/\s+as\s+/);
      if (local) bindings.push([local, exported]);
    }
    if (bindings.length > 0) reexports.push({ kind: "named", spec, bindings });
  }
  return reexports.length > 0 ? { importedSpecs, reexports } : NO_REEXPORTS;
}

function moduleExportsNeededName(
  id: string,
  importedNames: Set<string>,
  ctx: Rolldown.ChunkingContext,
  seen: Set<string>,
  reexportsOf: (id: string, code: string) => WorkspaceReexportInfo,
  declaredOf: (id: string, code: string) => Set<string>,
): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  const info = ctx.getModuleInfo(id);
  const code = info?.code ?? null;
  if (code === null) return true;
  for (const name of declaredOf(id, code)) {
    if (importedNames.has(name)) return true;
  }
  const { reexports } = reexportsOf(id, code);
  for (const edge of reexports) {
    if (edge.kind === "named") {
      for (const [local, exported] of edge.bindings) {
        if (importedNames.has(exported)) {
          importedNames.add(local);
          return true;
        }
      }
    } else if (edge.kind === "namespace") {
      if (importedNames.has(edge.alias)) return true;
    } else {
      for (const child of info!.importedIds) {
        if (resolvesTo(id, edge.spec, child) && moduleExportsNeededName(child, importedNames, ctx, seen, reexportsOf, declaredOf)) {
          return true;
        }
      }
    }
  }
  return false;
}

const LOCAL_EXPORT_LIST = /export\s*\{([^}]*)\}\s*(?!\s*from)(?:;|$)/gm;

// Names a module declares itself. `import { x } from "./y"; export { x };` is a
// re-export in disguise, so exported bindings that were imported are skipped.
function declaredExports(code: string): Set<string> {
  const importedBindings = new Set<string>();
  for (const [, list] of code.matchAll(NAMED_IMPORT)) {
    for (const part of list.split(",")) {
      const local = part.trim().split(/\s+as\s+/).pop();
      if (local) importedBindings.add(local);
    }
  }
  const names = new Set<string>();
  for (const [, name] of code.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/g)) {
    names.add(name);
  }
  if (/export\s+default\b/.test(code)) names.add("default");
  for (const [, list] of code.matchAll(LOCAL_EXPORT_LIST)) {
    for (const part of list.split(",")) {
      const [local, exported = local] = part.trim().split(/\s+as\s+/);
      if (local && !importedBindings.has(local)) names.add(exported);
    }
  }
  return names;
}

function computeStartupClosure(entry: string, ctx: Rolldown.ChunkingContext): Set<string> {
  const importedNames = new Set<string>(["default"]);
  // Barrels imported by a module that uses `import * as`: every re-export counts.
  const wholeBarrels = new Set<string>();
  const reexportCache = new Map<string, WorkspaceReexportInfo>();
  const reexportsOf = (id: string, code: string) => {
    let cached = reexportCache.get(id);
    if (!cached) {
      cached = parseWorkspaceReexports(code);
      reexportCache.set(id, cached);
    }
    return cached;
  };
  const declaredCache = new Map<string, Set<string>>();
  const declaredOf = (id: string, code: string) => {
    let cached = declaredCache.get(id);
    if (!cached) {
      cached = declaredExports(code);
      declaredCache.set(id, cached);
    }
    return cached;
  };
  for (;;) {
    const closure = new Set<string>();
    const sizeBefore = importedNames.size + wholeBarrels.size;
    const pending = [entry];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (closure.has(id)) continue;
      closure.add(id);
      const info = ctx.getModuleInfo(id);
      if (!info) continue;
      if (!isReexportBarrel(info.code)) {
        const code = info.code ?? "";
        const namespaceImport = NAMESPACE_IMPORT.test(code);
        for (const [, list] of code.matchAll(NAMED_IMPORT)) {
          for (const part of list.split(",")) {
            const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
            if (name) importedNames.add(name);
          }
        }
        // On a workspace mixed module (e.g. packages/shared/src/index.ts, which declares
        // exports of its own AND has `export ... from` lines), pure `export ... from` targets
        // that the module never `import`s itself enter startup only when a startup module
        // imports one of their exported names. node_modules barrels are handled separately
        // via isReexportBarrel / importExportBarrel above.
        const workspaceEdges = !NODE_MODULES.test(id) ? reexportsOf(id, code) : NO_REEXPORTS;
        for (const target of info.importedIds) {
          if (workspaceEdges.reexports.length === 0) {
            if (namespaceImport && isReexportBarrel(ctx.getModuleInfo(target)?.code ?? null)) wholeBarrels.add(target);
            pending.push(target);
            continue;
          }
          const targetReexports = workspaceEdges.reexports.filter((edge) => resolvesTo(id, edge.spec, target));
          const directlyImported = targetReexports.length === 0
            || [...workspaceEdges.importedSpecs].some((spec) => resolvesTo(id, spec, target));
          if (directlyImported || wholeBarrels.has(id)) {
            if (namespaceImport && isReexportBarrel(ctx.getModuleInfo(target)?.code ?? null)) wholeBarrels.add(target);
            pending.push(target);
            continue;
          }
          let needed = false;
          for (const edge of targetReexports) {
            if (edge.kind === "named") {
              for (const [local, exported] of edge.bindings) {
                if (importedNames.has(exported)) {
                  importedNames.add(local);
                  needed = true;
                }
              }
            } else if (edge.kind === "namespace") {
              if (importedNames.has(edge.alias)) {
                wholeBarrels.add(target);
                needed = true;
              }
            } else if (moduleExportsNeededName(target, importedNames, ctx, new Set(), reexportsOf, declaredOf)) {
              needed = true;
            }
          }
          if (needed) pending.push(target);
        }
        continue;
      }
      const built = importExportBarrel(info.code);
      const sideEffectImports = built?.sideEffectImports ?? reexportBarrelSideEffects(info.code) ?? [];
      if (built) {
        // A startup import of `X` from it needs the name X's source module exports.
        for (const [name, { source }] of built.sources) {
          if (importedNames.has(name) || wholeBarrels.has(id)) importedNames.add(source);
        }
      }
      for (const target of info.importedIds) {
        const code = ctx.getModuleInfo(target)?.code ?? null;
        if (sideEffectImports.some((spec) => resolvesTo(id, spec, target))) {
          pending.push(target);
          continue;
        }
        if (wholeBarrels.has(id) || code === null || isReexportBarrel(code)) {
          if (wholeBarrels.has(id) && isReexportBarrel(code)) wholeBarrels.add(target);
          pending.push(target);
          continue;
        }
        for (const name of declaredExports(code)) {
          if (importedNames.has(name)) {
            pending.push(target);
            break;
          }
        }
      }
    }
    if (importedNames.size + wholeBarrels.size === sizeBefore) return closure;
  }
}

/**
 * The entry's module id as the bundler names it. The config passes a native
 * absolute path (path.resolve), which on Windows has backslashes, while Vite
 * resolves module ids with forward slashes. Looking up the native path there
 * found no module, so the closure was the entry alone and nothing was grouped:
 * Raft Desktop's Windows renderer loaded ~330 files at startup instead of ~9.
 * Not vite's normalizePath: it converts only when the build runs on Windows,
 * so the Windows case could not be tested anywhere else.
 */
export function entryModuleId(entry: string, ctx: Pick<Rolldown.ChunkingContext, "getModuleInfo">): string {
  if (ctx.getModuleInfo(entry)) return entry;
  const slashed = entry.replace(/\\/g, "/");
  return ctx.getModuleInfo(slashed) ? slashed : entry;
}

function specMatchesTarget(fromId: string, spec: string, targetId: string): boolean {
  if (spec.startsWith(".")) return resolvesTo(fromId, spec, targetId);
  if (spec === "@botiverse/raft-shared") {
    return targetId.includes("/packages/shared/src/index.") || targetId.includes("/@botiverse/raft-shared/");
  }
  if (spec.startsWith("@botiverse/raft-shared/")) {
    const sub = spec.slice("@botiverse/raft-shared/".length);
    return targetId.includes(`/packages/shared/${sub}`) || targetId.includes(`/@botiverse/raft-shared/${sub}`);
  }
  const parts = spec.split("/");
  const pkg = spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  const subpath = parts.slice(spec.startsWith("@") ? 2 : 1).join("/");
  const pkgNeedle = `/node_modules/${pkg}/`;
  if (!targetId.includes(pkgNeedle)) return false;
  if (!subpath) return true;
  return targetId.includes(`/${subpath}`) || targetId.includes(`${subpath}.`);
}

const IMPORT_STATEMENT_WITH_SPEC = /\bimport\s*(?!type\b)(?:(\*\s*as\s+[\w$]+)|(?:([\w$]+)\s*,\s*)?\{([^}]*)\}|([\w$]+))\s*from\s*["']([^"']+)["']/g;

/**
 * Exact per-target closure for lightweight secondary entries (`publicArtifactEntry`).
 * Tracks which specific exported names are imported from EACH target module using
 * an O(V+E) worklist so giant barrels (`packages/shared/src/index.ts`,
 * `@botiverse/raft-ui`, `lucide-react`) only traverse the exact leaf modules that
 * `entry` actually imports — never pulling unrelated workspace libraries
 * (`@dnd-kit`, `zod`, `mdast`, `vendor-markdown`).
 */
function computeExactClosure(entry: string, ctx: Rolldown.ChunkingContext): Set<string> {
  const neededByModule = new Map<string, Set<string>>();
  const wholeModules = new Set<string>([entry]);
  const visited = new Set<string>();
  const processedWhole = new Set<string>();
  const processedNames = new Map<string, Set<string>>();
  const worklist: string[] = [entry];
  const inWorklist = new Set<string>([entry]);
  const reexportCache = new Map<string, WorkspaceReexportInfo>();
  const declaredCache = new Map<string, Set<string>>();
  const builtBarrelCache = new Map<string, ImportExportBarrel | null>();
  const pureBarrelCache = new Map<string, string[] | null>();
  const enqueue = (id: string) => {
    if (!inWorklist.has(id)) {
      inWorklist.add(id);
      worklist.push(id);
    }
  };
  const reexportsOf = (id: string, code: string) => {
    let cached = reexportCache.get(id);
    if (!cached) {
      cached = parseWorkspaceReexports(code);
      reexportCache.set(id, cached);
    }
    return cached;
  };
  const declaredOf = (id: string, code: string) => {
    let cached = declaredCache.get(id);
    if (!cached) {
      cached = declaredExports(code);
      declaredCache.set(id, cached);
    }
    return cached;
  };
  const builtOf = (id: string, code: string) => {
    if (!builtBarrelCache.has(id)) builtBarrelCache.set(id, importExportBarrel(code));
    return builtBarrelCache.get(id)!;
  };
  const pureOf = (id: string, code: string) => {
    if (!pureBarrelCache.has(id)) pureBarrelCache.set(id, reexportBarrelSideEffects(code));
    return pureBarrelCache.get(id)!;
  };
  const addNeeded = (target: string, names: Iterable<string>) => {
    if (wholeModules.has(target)) return;
    let set = neededByModule.get(target);
    if (!set) {
      set = new Set();
      neededByModule.set(target, set);
    }
    let grew = false;
    for (const n of names) {
      if (!set.has(n)) {
        set.add(n);
        grew = true;
      }
    }
    if (grew) enqueue(target);
  };
  const markWhole = (target: string) => {
    if (wholeModules.has(target)) return;
    wholeModules.add(target);
    enqueue(target);
  };

  while (worklist.length > 0) {
    const id = worklist.pop()!;
    inWorklist.delete(id);
    const info = ctx.getModuleInfo(id);
    if (!info) continue;
    const isWhole = wholeModules.has(id);
    if (isWhole && processedWhole.has(id)) continue;
    const needed = neededByModule.get(id) ?? new Set<string>();
    const doneNames = processedNames.get(id) ?? new Set<string>();
    const newNames: string[] = [];
    if (!isWhole) {
      for (const n of needed) {
        if (!doneNames.has(n)) {
          doneNames.add(n);
          newNames.push(n);
        }
      }
      processedNames.set(id, doneNames);
      if (newNames.length === 0) continue;
    } else {
      processedWhole.add(id);
    }

    const code = info.code ?? "";
    const built = builtOf(id, code);
    if (built) {
      for (const sideSpec of built.sideEffectImports) {
        for (const target of info.importedIds) {
          if (resolvesTo(id, sideSpec, target)) markWhole(target);
        }
      }
      const entriesToFollow = isWhole
        ? [...built.sources.values()]
        : newNames.map((name) => built.sources.get(name)).filter((v): v is { spec: string; source: string } => v !== undefined);
      for (const { spec, source } of entriesToFollow) {
        for (const target of info.importedIds) {
          if (resolvesTo(id, spec, target)) addNeeded(target, [source]);
        }
      }
      continue;
    }
    const pureSideEffects = pureOf(id, code);
    if (pureSideEffects !== null) {
      visited.add(id);
      for (const sideSpec of pureSideEffects) {
        for (const target of info.importedIds) {
          if (resolvesTo(id, sideSpec, target)) markWhole(target);
        }
      }
      const { reexports } = reexportsOf(id, code);
      for (const edge of reexports) {
        for (const target of info.importedIds) {
          if (!specMatchesTarget(id, edge.spec, target)) continue;
          if (isWhole) {
            markWhole(target);
          } else if (edge.kind === "named") {
            for (const [local, exported] of edge.bindings) {
              if (newNames.includes(exported)) addNeeded(target, [local]);
            }
          } else if (edge.kind === "namespace") {
            if (newNames.includes(edge.alias)) markWhole(target);
          } else {
            addNeeded(target, newNames);
          }
        }
      }
      continue;
    }

    const workspaceEdges = !NODE_MODULES.test(id) ? reexportsOf(id, code) : NO_REEXPORTS;
    if (!isWhole && workspaceEdges.reexports.length > 0) {
      const localDecls = declaredOf(id, code);
      let usesLocal = false;
      for (const name of newNames) {
        if (localDecls.has(name)) {
          usesLocal = true;
          break;
        }
      }
      const newSet = new Set(newNames);
      for (const edge of workspaceEdges.reexports) {
        for (const target of info.importedIds) {
          if (!specMatchesTarget(id, edge.spec, target)) continue;
          if (edge.kind === "named") {
            for (const [local, exported] of edge.bindings) {
              if (newSet.has(exported)) addNeeded(target, [local]);
            }
          } else if (edge.kind === "namespace") {
            if (newSet.has(edge.alias)) markWhole(target);
          } else if (moduleExportsNeededName(target, new Set(newNames), ctx, new Set(), reexportsOf, declaredOf)) {
            addNeeded(target, newNames);
          }
        }
      }
      if (!usesLocal) continue;
    }

    if (visited.has(id) && !isWhole) continue;
    visited.add(id);
    const clean = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const matchedTargets = new Set<string>();
    for (const match of clean.matchAll(IMPORT_STATEMENT_WITH_SPEC)) {
      const [, ns, defWithNamed, namedList, defOnly, spec] = match;
      const names = new Set<string>();
      if (defWithNamed || defOnly) names.add("default");
      if (namedList) {
        for (const part of namedList.split(",")) {
          const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
          if (name) names.add(name);
        }
      }
      for (const target of info.importedIds) {
        if (!specMatchesTarget(id, spec, target)) continue;
        matchedTargets.add(target);
        if (ns) markWhole(target);
        else if (names.size > 0) addNeeded(target, names);
      }
    }
    for (const target of info.importedIds) {
      if (matchedTargets.has(target)) continue;
      const isPureReexportOnly = workspaceEdges.reexports.some((edge) => specMatchesTarget(id, edge.spec, target))
        && ![...workspaceEdges.importedSpecs].some((spec) => specMatchesTarget(id, spec, target));
      if (isPureReexportOnly) continue;
      markWhole(target);
    }
  }
  return visited;
}

/** `inExactClosure(moduleId, ctx)` for a lightweight entry, computed once per build. */
function exactClosureOf(entry: string): (moduleId: string, ctx: Rolldown.ChunkingContext) => boolean {
  let closure: Set<string> | null = null;
  let entryId = entry;
  return (moduleId, ctx) => {
    if (!closure) {
      entryId = entryModuleId(entry, ctx);
      closure = computeExactClosure(entryId, ctx);
    }
    return moduleId !== entryId && closure.has(moduleId);
  };
}

/** `inEntryStartupClosure(moduleId, ctx)` for one entry, its closure computed once per build. */
function startupClosureOf(entry: string): (moduleId: string, ctx: Rolldown.ChunkingContext) => boolean {
  let closure: Set<string> | null = null;
  let entryId = entry;
  return (moduleId, ctx) => {
    if (!closure) {
      entryId = entryModuleId(entry, ctx);
      closure = computeStartupClosure(entryId, ctx);
    }
    return moduleId !== entryId && closure.has(moduleId);
  };
}


type CodeSplittingGroup = NonNullable<Exclude<NonNullable<Rolldown.OutputOptions["codeSplitting"]>, boolean>["groups"]>[number];

/**
 * The startup chunk groups for the app whose entry module is `entry` (an
 * absolute path): the stable vendor groups, then the entry's startup closure
 * split into vendor-icons-base-ui, vendor-zod-axios, vendor-startup,
 * vendor-raft-ui, app-stable (`appStable`, the web only) and app-shell
 * (`mergeVendor`, Desktop only: one `vendor` in place of the first six). Used by the web
 * (packages/web/vite.config.ts) and Raft Desktop's renderer
 * (apps/desktop/frontend/vite.config.ts), which share the app's source.
 */
export interface StartupChunkOptions {
  /**
   * Split app-stable out of app-shell. The web does: a returning visitor keeps
   * it cached across deploys. Raft Desktop doesn't: its renderer loads from
   * the app bundle (app://), never downloads it, and its first-screen gate
   * counts files.
   */
  appStable?: boolean;
  /**
   * One `vendor` group (all third-party code in the startup closure, raft-ui
   * apart) in place of the six vendor groups before vendor-raft-ui. The web
   * splits them so a deploy leaves most of them in a returning visitor's CDN
   * cache. Raft Desktop merges them: it loads from app.asar over app://, where
   * that cache does not exist and each first-screen file is one request the
   * main process answers. Gated by the startup closure like vendor-startup, so
   * a package only lazy pages import (where the web's vendor-react,
   * vendor-markdown and vendor-socketio would still name it) stays in their
   * lazy chunks.
   */
  mergeVendor?: boolean;
  /**
   * Optional lightweight public Artifact boot entry (the web build only).
   * Modules shared by both `entry` and `publicArtifactEntry` (outside
   * `vendor-react`) land in `boot-shared`; modules exclusive to
   * `publicArtifactEntry` land in `public-artifact` so anonymous `/artifacts/:id`
   * loads never pull `app-shell` or workspace vendors and signed-in startup
   * never pulls Porthole or `PublicArtifactPage`.
   */
  publicArtifactEntry?: string;
}

const WEB_SRC = /[\\/]packages[\\/]web[\\/]src[\\/]/;

/**
 * Pure `export ... from` barrels in `packages/web/src/` (e.g. `apps/artifacts/index.ts`,
 * `components/layout/appPanelHead.ts`, `features/objectWindows/index.ts`) execute no
 * top-level statements of their own. Marking them `moduleSideEffects: false` lets
 * Rolldown bind lazy consumers straight to the target module rather than emitting a
 * re-export import in `app-shell.js`.
 */
export function pureWebBarrelsWithoutSideEffectsPlugin(): Plugin {
  return {
    name: "raft-pure-web-barrels-without-side-effects",
    transform: {
      filter: { id: WEB_SRC },
      handler(code) {
        const sideEffects = reexportBarrelSideEffects(code);
        return sideEffects !== null && sideEffects.length === 0 ? { moduleSideEffects: false } : null;
      },
    },
  };
}

export function startupCodeSplittingGroups(
  entry: string,
  { appStable = false, mergeVendor = false, publicArtifactEntry }: StartupChunkOptions = {},
): CodeSplittingGroup[] {
  const rawInEntryStartupClosure = startupClosureOf(entry);
  const rawInPublicArtifactClosure = publicArtifactEntry ? exactClosureOf(publicArtifactEntry) : null;
  // Keep main.tsx's tiny synchronous boot-route helper and Vite's virtual preload helper
  // out of `boot-shared` and `app-shell` so `index.js` stays self-contained (~2 KB) and
  // never pulls `boot-shared` or `app-shell` before branching.
  const isEntryBootstrapHelper = (moduleId: string) =>
    moduleId.startsWith("\0") || /[\\/]src[\\/]boot[\\/]bootRouteDecision\.ts$/.test(moduleId);
  const inEntryStartupClosure = (moduleId: string, ctx: Rolldown.ChunkingContext) =>
    !isEntryBootstrapHelper(moduleId) && rawInEntryStartupClosure(moduleId, ctx);
  const inPublicArtifactClosure = rawInPublicArtifactClosure
    ? (moduleId: string, ctx: Rolldown.ChunkingContext) =>
        !isEntryBootstrapHelper(moduleId) && rawInPublicArtifactClosure(moduleId, ctx)
    : null;
  const PORTHOLE = vendorPackages(["@botiverse/porthole"]);
  const inBootShared = inPublicArtifactClosure
    ? (moduleId: string, ctx: Rolldown.ChunkingContext) =>
        !PORTHOLE.test(moduleId)
        && inPublicArtifactClosure(moduleId, ctx)
        && (inEntryStartupClosure(moduleId, ctx) || NODE_MODULES.test(moduleId))
    : null;
  const inPublicArtifactOnly = inPublicArtifactClosure
    ? (moduleId: string, ctx: Rolldown.ChunkingContext) =>
        inPublicArtifactClosure(moduleId, ctx) && !inEntryStartupClosure(moduleId, ctx)
    : null;
  // `mergeVendor` (Desktop): vendor-startup's rule under one name, so it also
  // takes what the web's first five vendor groups take from the first screen.
  const vendorGroups: CodeSplittingGroup[] = mergeVendor
    ? [{
        name: (moduleId, ctx) =>
          NODE_MODULES.test(moduleId) && !RAFT_UI.test(moduleId) && inEntryStartupClosure(moduleId, ctx) ? "vendor" : null,
        debugName: "vendor",
      }]
    : [
      // react-router-dom only re-exports react-router, so name the package that
      // holds the code.
      { name: "vendor-react", test: vendorPackages(["react", "react-dom", "react-router", "react-router-dom"]) },
      {
        name: "vendor-markdown",
        test: vendorPackages(["react-markdown", "remark-breaks", "remark-gfm", "rehype-raw", "rehype-sanitize"]),
      },
      { name: "vendor-socketio", test: vendorPackages(["socket.io-client"]) },
      ...(inBootShared
        ? [
          {
            name: (moduleId: string, ctx: Rolldown.ChunkingContext) => (inBootShared(moduleId, ctx) ? "boot-shared" : null),
            debugName: "boot-shared",
            includeDependenciesRecursively: false,
          },
        ]
        : []),
      // What changes often: icons (added in many releases) and Base UI (which
      // parts the first paint uses shift with raft-ui upgrades). Alone, they
      // rename only this chunk.
      {
        name: (moduleId, ctx) =>
          (ICONS.test(moduleId) || BASE_UI.test(moduleId)) && inEntryStartupClosure(moduleId, ctx) ? "vendor-icons-base-ui" : null,
        debugName: "vendor-icons-base-ui",
      },
      // The two largest libraries that rarely change, apart from vendor-startup
      // so the app's import order cannot shuffle them against the rest.
      {
        name: (moduleId, ctx) =>
          (ZOD.test(moduleId) || AXIOS.test(moduleId)) && inEntryStartupClosure(moduleId, ctx) ? "vendor-zod-axios" : null,
        debugName: "vendor-zod-axios",
      },
      // Third-party code the first paint needs, apart from the app's own: it
      // changes only when a dependency does, so a deploy leaves it cached.
      // raft-ui moves with the app (several releases a day), so it has its
      // own chunk, after this one: a group also takes the dependencies of
      // what it captures, and raft-ui's (Base UI...) belong here.
      {
        name: (moduleId, ctx) =>
          NODE_MODULES.test(moduleId) && !RAFT_UI.test(moduleId) && inEntryStartupClosure(moduleId, ctx) ? "vendor-startup" : null,
        debugName: "vendor-startup",
      },
    ];
  return [
    ...vendorGroups,
    {
      name: (moduleId, ctx) => (RAFT_UI.test(moduleId) && inEntryStartupClosure(moduleId, ctx) ? "vendor-raft-ui" : null),
      debugName: "vendor-raft-ui",
    },
    // The app's slow-moving part, apart from app-shell so a deploy leaves it cached.
    ...(appStable
      ? [{
          name: (moduleId: string, ctx: Rolldown.ChunkingContext) =>
            !NODE_MODULES.test(moduleId) && APP_STABLE.test(moduleId) && inEntryStartupClosure(moduleId, ctx) ? "app-stable" : null,
          debugName: "app-stable",
        }]
      : []),
    {
      name: (moduleId, ctx) => (inEntryStartupClosure(moduleId, ctx) ? "app-shell" : null),
      debugName: "app-shell",
      includeDependenciesRecursively: false,
    },
    // Placed AFTER all full-app startup groups so no module reachable from `fullAppEntry`
    // can ever land in `public-artifact`.
    ...(inPublicArtifactOnly
      ? [{
          name: (moduleId: string, ctx: Rolldown.ChunkingContext) => (inPublicArtifactOnly(moduleId, ctx) ? "public-artifact" : null),
          debugName: "public-artifact",
          includeDependenciesRecursively: false,
        }]
      : []),
  ];
}
