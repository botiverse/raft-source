import { createContext } from "react";

/**
 * Clamps every message body under it to this many lines, with Show more to
 * read the rest, whatever the channel's collapse setting (null: the channel's
 * setting and the 320px fold; CollapsibleMessageContent). The send-prompt
 * dialog's look back at a DM (features/sendPrompt) clamps to 3.
 */
export const MessageContentClampLinesContext = createContext<number | null>(null);
