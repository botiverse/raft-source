/**
 * The hidden `__cursor-child` mode of the single-file (SEA) Computer: one
 * Cursor SDK child that OAR starts for a session or a sign-in, model or status
 * call (`createCursorRuntime({ execution: "subprocess", childProcess })`).
 * OAR spawns `childProcess.command` with `[...childProcess.args, spec]`, so
 * with `args: [CURSOR_CHILD_MODE]` the spec is the last argv element and the
 * mode the one before it (`<exe> <exe> __cursor-child <spec>` in a SEA). The
 * SEA loader routes the mode to its own small asset (computer
 * scripts/native/seaEntries.mjs SEA_CURSOR_CHILD_ENTRY), whose entry is
 * cursorChildEntry.ts. No OAR import here: the daemon reads the mode name.
 */
export const CURSOR_CHILD_MODE = "__cursor-child";

/** The opaque spec OAR passed, or a thrown error when argv is not `... __cursor-child <spec>`. */
export function cursorChildSpecFromArgv(argv: readonly string[]): string {
  const spec = argv.at(-1);
  if (argv.length < 2 || argv.at(-2) !== CURSOR_CHILD_MODE || spec === undefined || spec.trim() === "") {
    throw new Error(`raft-computer ${CURSOR_CHILD_MODE}: expected the child spec as the argument after ${CURSOR_CHILD_MODE}`);
  }
  return spec;
}
