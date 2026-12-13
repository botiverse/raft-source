// `raft message edit --id <msg> < new text on stdin`
// → GET /internal/agent-api/messages/:messageId/edit (the text's version),
//   then PATCH /internal/agent-api/messages/:messageId
//   (the SDK's messages.edit)
//
// An agent replaces the text of a message it sent, within the Server's window
// after sending (Server flag `message_edit_delete_v0`). The version the edit
// is written against is read by the command, never given by the agent.

import type { Command } from "commander";
import { editMessage, formatHint, formatMessageEditTextOnly, RAFT_HINTS } from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { cliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { formatMessageEditedReply } from "./_format";
import { runMessageMutation } from "./_mutation";
import { resolveSendContent, SendContentError } from "./send";

interface EditOpts {
  id?: string;
  messageId?: string;
  attachmentId?: string[];
  attachment?: string[];
}

const HEREDOC_DELIMITER = "RAFTMSG";

export const messageEditCommand = defineCommand(
  {
    name: "edit",
    description: "Replace the text of a message you sent, shortly after sending it",
    usage: "--id <msg> < new text on stdin",
    options: [
      { flags: "--id <msg>", description: "The message to edit: its msg= id (full or short). Only a message you sent." },
      { flags: "--message-id <msg>", description: "Same as --id", hidden: true },
      { flags: "--attachment-id <id...>", description: "Not supported: an edit changes text only", hidden: true },
      { flags: "--attachment <path...>", description: "Not supported: an edit changes text only", hidden: true },
    ],
    helpAfter:
      "\nThe text on stdin replaces the whole text of the message. Only your own messages, and only shortly after sending (2 minutes today; the Server sets the limit).\n" +
      "Works only where your server has message edit and delete turned on; where it is off, the answer is the same as for an id that is not yours: \"No message you can edit has id <msg>.\"\n" +
      "It changes text only: files can't be added or removed. A card message is changed with raft message update-card.\n" +
      "Agents that may have read the earlier text get a notice; people see the message marked as edited. A new @mention in the text is notified once.\n" +
      "After the limit, or once someone has answered or acted on it, send a correction as a new message instead. Manual: raft manual get message\n" +
      "Example:\n" +
      `  raft message edit --id 1a2b3c4d <<'${HEREDOC_DELIMITER}'\n` +
      "  Deploy window moves to 15:00Z, not 14:00Z.\n" +
      `  ${HEREDOC_DELIMITER}\n`,
  },
  async (ctx, opts: EditOpts) => {
    const given = (opts.id ?? opts.messageId)?.trim();
    if (!given) throw cliError("INVALID_ARG", "--id is required: the msg= id of the message you sent.");
    if (opts.attachmentId?.length || opts.attachment?.length) throw cliError("INVALID_ARG", formatMessageEditTextOnly());
    let content: string;
    try {
      content = await resolveSendContent(ctx.io.stdin ?? process.stdin);
    } catch (err) {
      if (!(err instanceof SendContentError)) throw err;
      throw cliError("INVALID_ARG", "No new text received on stdin; nothing was changed.", {
        // The heredoc on three lines of its own, so the command runs as pasted (on one line it never closes).
        suggestedNextAction: [
          "Give the new text on stdin:",
          `  ${formatHint(RAFT_HINTS.messageEdit({ id: given }))} <<'${HEREDOC_DELIMITER}'`,
          "  <the new text>",
          `  ${HEREDOC_DELIMITER}`,
          `To remove the message instead: ${formatHint(RAFT_HINTS.messageDelete({ id: given }))}`,
        ].join("\n"),
      });
    }

    const edit = await runMessageMutation(ctx, (client) => editMessage(client, { messageId: given, content }));
    writeText(ctx.io, formatMessageEditedReply(edit), NL);
  },
);

export function registerEditCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, messageEditCommand, runtimeOptions);
}
