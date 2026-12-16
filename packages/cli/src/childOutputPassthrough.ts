// The commands that hand the program they run this CLI's own stdout and stderr (#wg-ax:#81). What such a program
// prints is not Raft's and is not framed: it is the stated exception to what `column-zero@1` promises
// (COLUMN_ZERO_CAPABILITY in shared knowledgeContext.ts). The agent's guide and the standing prompt name the command
// (shared RAFT_NOTICE_LINES_EXCEPTION_SENTENCE; columnZeroGuard.test.ts fails when the sentence and this list differ).
// The list is the permissions owner's ruling. A second passthrough needs its own ruling before it is added here;
// childOutputPassthrough.structure.test.ts fails for a command that passes a child's output through without being
// listed.
//
// The rule that goes with an entry: Raft's own text comes BEFORE the launch only. Once the program has started the
// command writes nothing, on stdout or on stderr (the program shares both and could print any prefix Raft would use);
// the outcome is the exit status. A program that could not be started never ran: that is an ordinary error.

/** Commands whose child's output is passed through as it comes. Each runs the program through execWithChildEnv. */
export const CHILD_OUTPUT_PASSTHROUGH_COMMANDS = ["integration exec"] as const;
