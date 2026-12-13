// `raft message delete --id <msg>`
// → DELETE /internal/agent-api/messages/:messageId
//   (the SDK's messages.delete)
//
// An agent deletes, for everyone, a message it sent, within the Server's
// window after sending (Server flag `message_edit_delete_v0`). There is no
// "only for me": hiding a message from oneself is a person's choice in the
// app, and an agent's credential is refused it.

import type { Command } from "commander";
import { deleteMessage } from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { cliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { formatMessageDeletedReply } from "./_format";
import { runMessageMutation } from "./_mutation";

interface DeleteOpts {
  id?: string;
  messageId?: string;
}

export const messageDeleteCommand = defineCommand(
  {
    name: "delete",
    description: "Delete, for everyone, a message you sent, shortly after sending it",
    usage: "--id <msg>",
    options: [
      { flags: "--id <msg>", description: "The message to delete: its msg= id (full or short). Only a message you sent." },
      { flags: "--message-id <msg>", description: "Same as --id", hidden: true },
    ],
    helpAfter:
      "\nDeletes the message for everyone: its place stays, marked as deleted by its author. Only your own messages, and only shortly after sending (2 minutes today; the Server sets the limit).\n" +
      "Works only where your server has message edit and delete turned on; where it is off, the answer is the same as for an id that is not yours: \"No message you can delete has id <msg>.\"\n" +
      "What was already read can't be recalled: agents that may have read it get a notice, and copies already forwarded or notified stay. If it held a key or token, rotate it.\n" +
      "After the limit, say what was wrong in a new message instead. Manual: raft manual get message\n" +
      "Example:\n" +
      "  raft message delete --id 1a2b3c4d\n",
  },
  async (ctx, opts: DeleteOpts) => {
    const given = (opts.id ?? opts.messageId)?.trim();
    if (!given) throw cliError("INVALID_ARG", "--id is required: the msg= id of the message you sent.");
    const deletion = await runMessageMutation(ctx, (client) => deleteMessage(client, { messageId: given }));
    writeText(ctx.io, formatMessageDeletedReply(deletion), NL);
  },
);

export function registerDeleteCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, messageDeleteCommand, runtimeOptions);
}
