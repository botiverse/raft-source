// Every command `cont` can resume. A command that pauses (runContinuable)
// must be listed here too, or its continuations are refused as
// UNKNOWN_COMMAND. All are behind the continuation pilot: `raft message
// send` held for unseen messages or at the thread-target check
// (message/send.ts), `raft message forward` held for a wider audience or
// unread messages (message/forward.ts), and the task writes held for unseen
// messages (task/_taskWriteContinuation.ts), and their guidance question
// first; `raft artifact push` held by the Server or for having no page
// (artifact/_pushContinuation.ts), and `raft attachment upload` of an HTML or
// Markdown file (attachment/_uploadContinuation.ts); `raft action prepare`
// of a question card that would be answered in a form
// (action/_prepareContinuation.ts).
import { actionPrepareContinuation } from "../action/_prepareContinuation";
import { artifactPushContinuation } from "../artifact/_pushContinuation";
import { attachmentUploadContinuation } from "../attachment/_uploadContinuation";
import { messageForwardContinuation } from "../message/forward";
import { messageSendContinuation } from "../message/send";
import { TASK_AMEND_WRITE } from "../task/amend";
import { TASK_ASSIGN_WRITE } from "../task/assign";
import { TASK_CLAIM_WRITE } from "../task/claim";
import { TASK_CREATE_WRITE } from "../task/create";
import { TASK_UNASSIGN_WRITE } from "../task/unassign";
import { TASK_UNCLAIM_WRITE } from "../task/unclaim";
import { TASK_UPDATE_WRITE } from "../task/update";
import { taskWriteContinuation, type TaskWriteBody, type TaskWriteCommand } from "../task/_taskWriteContinuation";
import type { CliContinuationCommandSource } from "./_runtime";

// Each entry runs only its own records (args it wrote itself), so the table can hold them at one type.
const TASK_WRITES: ReadonlyArray<TaskWriteCommand<TaskWriteBody & never, unknown>> = [
  TASK_CREATE_WRITE,
  TASK_CLAIM_WRITE,
  TASK_ASSIGN_WRITE,
  TASK_UNASSIGN_WRITE,
  TASK_UNCLAIM_WRITE,
  TASK_UPDATE_WRITE,
  TASK_AMEND_WRITE,
];

export const CLI_CONTINUATION_COMMANDS: readonly CliContinuationCommandSource[] = [
  messageSendContinuation,
  messageForwardContinuation,
  ...TASK_WRITES.map((command): CliContinuationCommandSource => (ctx, invocation) => taskWriteContinuation(ctx, invocation, command)),
  (ctx, invocation) => artifactPushContinuation(ctx, invocation),
  (ctx, invocation) => attachmentUploadContinuation(ctx, invocation),
  (ctx, invocation) => actionPrepareContinuation(ctx, invocation),
];
