/**
 * The send-prompt composer's draft slot (messageStore drafts). Not a
 * conversation (draftPlaces), and seeded with the prompt each time the dialog
 * opens, so an edit is never kept after closing.
 */
export const SEND_PROMPT_DRAFT_KEY = "send-prompt:composer";
