// `raft integration token --exec --stdout-file PATH` (permissions owner's ruling, #proj-runtime:19d8dd36 msg 60d4d78a):
// the receiving program's stdout, with the issued JWT redacted, goes to a new file the caller names instead of to
// Raft's stdout, which keeps the gutter. A script reads the bytes it asked for by name; an agent sees one line of
// Raft's saying where they went.
//
// The file is created safely: it must not exist (a symlink to anything, even nothing, counts), and it is checked before
// the program runs, so a typo runs nothing. The output goes to a temp file in the same directory, opened with
// O_CREAT|O_EXCL|O_NOFOLLOW and mode 0600, and the temp file is linked to PATH only when it is complete and synced.
// link(2) fails with EEXIST when PATH appeared meanwhile: unlike rename(2), it never replaces a file. So PATH is
// either absent or whole, and it is never someone else's file overwritten.
//
// The bytes are what the framed output would carry, without the gutter: the same redaction (token.ts redactedWriter),
// which reads the stdout as UTF-8 text. UTF-8 output (JSON, text) arrives byte for byte; an invalid sequence would
// arrive as U+FFFD, as it does on the framed stdout.
import { closeSync, constants, fchmodSync, fsyncSync, linkSync, lstatSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { cliError } from "../../core/errors";
import { exceptionText, outside, outsidePath } from "../../core/outsideText";

export interface StdoutFile {
  /** PATH, absolute. */
  readonly path: string;
  /** A piece of the program's stdout (already redacted). A write error is kept and reported by `commit`. */
  write(text: string): void;
  /** Sync the temp file and link it to PATH; the temp file is removed either way. */
  commit(): { path: string; bytes: number };
  /** Remove the temp file; PATH is not created. */
  discard(): void;
}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** After the program ran and its stdout could not be kept: it ran once already, so a second run is the agent's call. */
const STDOUT_LOST_NEXT_STEP = "The program did run and its stdout was not kept. Run the command again only if running the program twice is safe.";
const STDOUT_LOST_PATH_TAKEN_NEXT_STEP = "The program did run and its stdout was not kept. If running the program twice is safe, run the command again with a --stdout-file path that does not exist.";

/**
 * Check PATH and open the temp file beside it, before the program runs. Refuses a path that exists or is a symlink, a
 * path whose directory does not exist, and a directory the temp file can't be created in.
 */
export function openStdoutFile(given: string): StdoutFile {
  const target = path.resolve(given);
  const refuse = (why: string, cause?: unknown) => cliError(
    undefined,
    cause === undefined
      ? outside`--stdout-file ${outsidePath(target)} ${why}; nothing was run`
      : outside`--stdout-file ${outsidePath(target)} ${why} (${exceptionText(cause)}); nothing was run`,
    { suggestedNextAction: "Name a new file in an existing directory: raft creates it and never replaces a file." },
  );
  if (given.endsWith("/")) throw refuse("names a directory, not a file");
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(target);
  } catch (error) {
    if (errno(error) !== "ENOENT") throw refuse("can't be checked", error);
  }
  if (existing?.isSymbolicLink()) throw refuse("is a symlink");
  if (existing) throw refuse("already exists");
  const dir = path.dirname(target);
  let dirStat: ReturnType<typeof statSync>;
  try {
    dirStat = statSync(dir);
  } catch (error) {
    if (errno(error) === "ENOENT") throw refuse("is in a directory that does not exist");
    throw refuse("is in a directory that can't be read", error);
  }
  if (!dirStat.isDirectory()) throw refuse("is not in a directory");
  const temp = path.join(dir, `.raft-stdout-${randomBytes(9).toString("hex")}.tmp`);
  let fd: number | null;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    throw refuse("can't be created in its directory", error);
  }
  // The mode given to open is cut by the umask; make it exactly 0600.
  try {
    fchmodSync(fd, 0o600);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw refuse("can't be created in its directory", error);
  }
  let bytes = 0;
  let writeError: unknown;
  const close = () => {
    if (fd === null) return;
    const open = fd;
    fd = null;
    closeSync(open);
  };
  const removeTemp = () => {
    try { unlinkSync(temp); } catch { /* already gone */ }
  };
  return {
    path: target,
    write(text: string): void {
      if (fd === null || writeError !== undefined || text === "") return;
      const buffer = Buffer.from(text, "utf8");
      try {
        let offset = 0;
        while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
        bytes += buffer.length;
      } catch (error) {
        writeError = error;
      }
    },
    commit(): { path: string; bytes: number } {
      try {
        if (writeError !== undefined) throw cliError(undefined, outside`The program's stdout was not written to ${outsidePath(target)}: ${exceptionText(writeError)}`, { suggestedNextAction: STDOUT_LOST_NEXT_STEP });
        try {
          fsyncSync(fd!);
          close();
          linkSync(temp, target);
        } catch (error) {
          throw cliError(undefined, errno(error) === "EEXIST"
            ? outside`The program's stdout was not written to ${outsidePath(target)}: a file appeared there while it ran.`
            : outside`The program's stdout was not written to ${outsidePath(target)}: ${exceptionText(error)}`, {
            suggestedNextAction: errno(error) === "EEXIST" ? STDOUT_LOST_PATH_TAKEN_NEXT_STEP : STDOUT_LOST_NEXT_STEP,
          });
        }
        return { path: target, bytes };
      } finally {
        try { close(); } catch { /* the error that matters is already thrown */ }
        removeTemp();
      }
    },
    discard(): void {
      try { close(); } catch { /* nothing was kept */ }
      removeTemp();
    },
  };
}
