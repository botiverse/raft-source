// #40 `raft worker start --cwd`: where a launch's session (or process) starts.
// Every launch reads it here, so no launch passes the agent's own directory as
// a session's cwd by hand (launchSessionCwd.test.ts walks the launch files).

import type { SpawnContext } from "./drivers/types";

/** A Worker's `--cwd` (`SpawnContext.sessionCwd`), else the agent's own directory. */
export function launchSessionCwd(ctx: Pick<SpawnContext, "workingDirectory" | "sessionCwd">): string {
  return ctx.sessionCwd ?? ctx.workingDirectory;
}
