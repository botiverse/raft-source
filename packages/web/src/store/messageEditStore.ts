import { create } from "zustand";
import { MESSAGE_EDIT_DRAFT_PREFIX } from "./draftStorage";
import { useMessageStore } from "./messageStore";
import { registerServerReset } from "./serverResetRegistry";
import type { MessageBodySnapshot } from "../components/message/messageMutationClient";

// Editing your own message (#proj-chat:#55, design 2b): the one edit open in
// this tab, and the text an edit that can't be saved hands to its
// conversation's composer.
//
// The edit box is a real composer (MessageInput) on its own draft key, so the
// conversation's own draft is never touched while editing: on a phone, closing
// the edit brings the bottom composer back with that draft as it was.

/** Where the edit box is: in the message's row (desktop), or in the bottom composer (phone). */
export type MessageEditSurface = "inline" | "composer";

export interface MessageEditSession {
  /** This edit (a message edited again is a new edit): a late answer for an earlier one changes nothing. */
  edit: number;
  messageId: string;
  /** The message's own conversation (for patches and mentions). */
  channelId: string;
  /** The conversation's bottom composer (its draft key), where unsaved text goes. */
  composerKey: string;
  surface: MessageEditSurface;
  /** The edit box's own draft key. */
  draftKey: string;
  /** The text the box opened with (the visible text, or the server's copy that replaced it). */
  openedText: string;
  /** The server's edit window in minutes, for the "sent more than N minutes ago" notice. */
  windowMinutes: number;
  /** The revision the next save is made from; null until the server's copy arrives (Save waits for it). */
  base: MessageBodySnapshot | null;
  /** The message changed elsewhere since `base` (2b's conflict notice), else null. */
  conflict: MessageBodySnapshot | null;
  /** A save is on its way: Save waits, and its own echo isn't another device's edit. */
  saving: boolean;
  /** Bumped when the box's text is replaced from outside, so the composer re-reads its draft. */
  seed: number;
}

/** Text an edit couldn't save, for a conversation's composer: put before its draft, with a one-line notice. */
export interface ComposerHandoff {
  text: string;
  notice: string;
}

interface MessageEditState {
  session: MessageEditSession | null;
  handoffs: Record<string, ComposerHandoff>;
}

export const useMessageEditStore = create<MessageEditState>(() => ({ session: null, handoffs: {} }));

export function messageEditDraftKey(messageId: string): string {
  return `${MESSAGE_EDIT_DRAFT_PREFIX}${messageId}`;
}

let lastEdit = 0;

/** Open the edit box on a message with its visible text; any other open edit is dropped. Returns the edit. */
export function startMessageEdit(input: {
  messageId: string;
  channelId: string;
  composerKey: string;
  surface: MessageEditSurface;
  text: string;
  windowMinutes: number;
}): number {
  endMessageEdit();
  const draftKey = messageEditDraftKey(input.messageId);
  useMessageStore.getState().setDraft(draftKey, input.text);
  const { text, ...rest } = input;
  lastEdit += 1;
  useMessageEditStore.setState({
    session: { ...rest, edit: lastEdit, draftKey, openedText: text, base: null, conflict: null, saving: false, seed: 0 },
  });
  return lastEdit;
}

/** Close the open edit (or only `edit`, when given); its box's text is dropped. */
export function endMessageEdit(edit?: number): void {
  const { session } = useMessageEditStore.getState();
  if (!session || (edit !== undefined && session.edit !== edit)) return;
  useMessageStore.getState().clearDraft(session.draftKey);
  useMessageEditStore.setState({ session: null });
}

/** Change `edit` if it is still open. */
export function updateMessageEdit(edit: number, change: Partial<Pick<MessageEditSession, "base" | "conflict" | "saving">>): void {
  useMessageEditStore.setState((state) => (
    state.session?.edit === edit ? { session: { ...state.session, ...change } } : state
  ));
}

/** Replace the edit's text with the server's copy, re-seeding its composer; it counts as untouched again. */
export function replaceMessageEditText(edit: number, text: string): void {
  const { session } = useMessageEditStore.getState();
  if (session?.edit !== edit) return;
  useMessageStore.getState().setDraft(session.draftKey, text);
  useMessageEditStore.setState({ session: { ...session, openedText: text, seed: session.seed + 1 } });
}

/** `edit`, if it is still open. */
export function currentMessageEdit(edit: number): MessageEditSession | null {
  const { session } = useMessageEditStore.getState();
  return session?.edit === edit ? session : null;
}

/** The open edit's text now (its box's draft). */
export function messageEditText(session: MessageEditSession): string {
  return useMessageStore.getState().drafts[session.draftKey] ?? "";
}

/** End `edit` and hand `text` to its conversation's composer with `notice` above it. */
export function handEditToComposer(edit: number, text: string, notice: string): void {
  const { session } = useMessageEditStore.getState();
  if (session?.edit !== edit) return;
  const { composerKey } = session;
  endMessageEdit(edit);
  if (!text.trim()) return;
  useMessageEditStore.setState((state) => ({ handoffs: { ...state.handoffs, [composerKey]: { text, notice } } }));
}

/**
 * Hand each text for `composerKey` to `take` once, now if one is waiting (the
 * composer mounts after a phone edit closes) and whenever one arrives.
 */
export function subscribeComposerHandoff(composerKey: string, take: (handoff: ComposerHandoff) => void): () => void {
  const check = (state: MessageEditState) => {
    const handoff = state.handoffs[composerKey];
    if (!handoff) return;
    takeComposerHandoff(composerKey);
    take(handoff);
  };
  check(useMessageEditStore.getState());
  return useMessageEditStore.subscribe(check);
}

function takeComposerHandoff(composerKey: string): void {
  useMessageEditStore.setState((state) => {
    if (!(composerKey in state.handoffs)) return state;
    const handoffs = { ...state.handoffs };
    delete handoffs[composerKey];
    return { handoffs };
  });
}

/** The handed-over text first, a blank line, then the draft that was there (2b: never overwrite a draft). */
export function mergeHandoffIntoDraft(text: string, draft: string): string {
  return draft.trim() ? `${text}\n\n${draft}` : text;
}

registerServerReset(() => {
  endMessageEdit();
  useMessageEditStore.setState({ handoffs: {} });
});
