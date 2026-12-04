/**
 * Entry of the Cursor SDK child in the single-file (SEA) Computer
 * (`__cursor-child`, see cursorChildArgv.ts): hands the spec to OAR's
 * `runCursorChild`, which takes the process over (IPC, signals, exit) and
 * imports the SDK from the spec's file URL. Nothing else runs: no trust store,
 * no Raft home, no service. The Computer build bundles this module alone as
 * `cursor-child.cjs` (scripts/native/build.mjs bundleCursorChildCjs); the
 * daemon graph never imports it (oarLoader.test.ts source guard).
 */
import { runCursorChild } from "@botiverse/oar/runtimes/cursor";
import { cursorChildSpecFromArgv } from "./cursorChildArgv";

export function runCursorChildEntry(argv: readonly string[] = process.argv, run: (spec: string) => void = runCursorChild): void {
  run(cursorChildSpecFromArgv(argv));
}
