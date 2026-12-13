import type { IntlShape } from "react-intl";
import type { ToastCommands } from "@botiverse/raft-ui";
import type { Message } from "../../store/messageStore";
import { applyLocalMessagePatch } from "../../store/messageUpdatedApply";
import { useServerStore } from "../../store/serverStore";
import {
  clearDeletedForEveryoneLocally,
  clearHiddenForMe,
  forgetLocalMessageDeletes,
  markDeletedForEveryoneLocally,
  markHiddenForMe,
  setRowToast,
} from "./localMessageDeletes";
import { mutableUntilOf, mutationWindowMinutes } from "./messageMutation";
import { deleteMessageForEveryone, hideMessageForMe, MessageMutationError } from "./messageMutationClient";
import { applyMessageHiddenForMe } from "./messageHiddenForMe";

// Delete with Undo (#proj-chat:#65; Tenny eefc2a74, Warden + Kirby, Jasper's review):
//
// - Confirming a delete changes this device at once (the row turns into its
//   notice, or leaves the list for "delete for me") and shows a toast with
//   Undo. Nothing is sent meanwhile: Undo only puts the row back here, and
//   nobody else ever saw anything.
// - The toast's own timer is the wait (MESSAGE_DELETE_UNDO_MS): it pauses, as
//   every toast does, while the pointer is on it or focus is in it (a keyboard
//   or screen-reader user who reached Undo keeps it), and the request goes
//   once the toast is gone (its time is up, closed, swiped, or pushed out by
//   another toast: the provider shows one at a time). And at once when the
//   page goes away or is hidden (pagehide, a refresh, navigating off, the tab
//   going to the background: mobile Safari may never fire pagehide), as a
//   keepalive request that outlives the page, or when the person signs out
//   (before the session is cleared, so it still carries their token). Signing
//   out then forgets what this device showed as deleted, and whatever those
//   requests answer later shows nothing: the next account in this tab, maybe
//   on the same server, sees the server's messages as they are for them.
// - One toast for every waiting delete: a second delete joins the first's
//   toast ("Deleted 2 messages · Undo"), which starts its time again; its Undo
//   brings them all back. Our own other toasts (a refusal for another row) wait
//   until it is gone rather than push it out; a "Deleted" that can't be undone
//   isn't shown while it is there (the row's notice says it already).
// - The server counts the 2-minute window when the request arrives, with no
//   grace. So a delete for everyone that close to its window's end skips the
//   wait: it is sent at once and its toast says only "Deleted", without Undo.
//   One that waits is sent on its own shortly before its window ends
//   (MESSAGE_DELETE_SEND_MARGIN_MS), however long the toast stays (paused, or
//   started again by a later delete), and leaves the toast's count. Delete for
//   me has no window and waits for the toast.
// - Each delete is sent to the server it was made on, named in the request,
//   whatever server shows by then. Its outcome changes nothing on another
//   server's screen (no refusal toast there, also not one that waited for the
//   Undo toast): the rows it would put back aren't there.
// - A refusal or a failure puts the row back and says why in a toast. There is
//   never a blocking dialog after the confirm.
// - The row back (Undo, a refusal): focus that nothing holds any more (the
//   toast's Undo, gone with its toast; the page, where it fell when the row
//   left) goes to the row, so a keyboard user carries on from it: the newest
//   one that shows, when Undo brings back several.
//
// Pending deletes live here, not in a row: the row may unmount meanwhile (a
// message hidden for me leaves its list; the conversation may change).

/** How long the Undo toast stays (paused while hovered or focused), and so how long a delete waits before it is sent. */
export const MESSAGE_DELETE_UNDO_MS = 5_000;
/**
 * Room for the request's way to the server: a delete for everyone whose
 * window ends sooner than the wait plus this is sent at once, and one that
 * waits is sent this long before its window ends.
 */
export const MESSAGE_DELETE_SEND_MARGIN_MS = 3_000;
/** On every toast about a row's delete (Undo, Deleted, a refusal), so the row can keep clear of it (useRowAboveUndoToast). */
export const MESSAGE_DELETE_UNDO_TOAST_CLASS = "message-delete-undo-toast";
/** The 409 carries no window; a message the menu offers always has its own `mutableUntil`, so this is only a type fallback. */
const DEFAULT_WINDOW_MINUTES = 2;
/** setTimeout runs a delay past its 32-bit limit at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export type MessageDeleteScope = "everyone" | "me";

interface DeleteContext {
  toast: ToastCommands;
  formatMessage: IntlShape["formatMessage"];
}

interface PendingDelete {
  message: Message;
  scope: MessageDeleteScope;
  /** The server it was deleted on (null: none was current); its request names it. */
  serverId: string | null;
  /** A delete for everyone: sent on its own before its window ends, whatever the toast does. */
  deadline: ReturnType<typeof setTimeout> | null;
}

/** The one Undo toast and the deletes waiting on it, oldest first. */
interface UndoToast extends DeleteContext {
  id: string;
  items: Map<string, PendingDelete>;
}

let undoToast: UndoToast | null = null;
let undoToastSeq = 0;
/** A toast about a row's delete on this server, held back while the Undo toast shows. */
interface HeldToast {
  serverId: string | null;
  open: () => void;
}
/** Our own toasts held back while the Undo toast shows (shown, in order, once it is gone, if their server still shows). */
let heldToasts: HeldToast[] = [];
/** Which session this is: signing out starts the next, and a request made in an earlier one shows nothing. */
let session = 0;
/** How many toasts about each message's delete are open (one replacing another overlaps for a moment). */
const openRowToasts = new Map<string, number>();
let rowToastSeq = 0;

type ToastOptions = NonNullable<Parameters<ToastCommands["info"]>[1]>;

/** A toast about this message's delete shows: its row keeps clear of it. */
function holdRowClear(messageId: string): void {
  openRowToasts.set(messageId, (openRowToasts.get(messageId) ?? 0) + 1);
  rowToastSeq += 1;
  setRowToast(messageId, rowToastSeq);
}

function releaseRowClear(messageId: string): void {
  const left = (openRowToasts.get(messageId) ?? 1) - 1;
  if (left <= 0) {
    openRowToasts.delete(messageId);
    setRowToast(messageId, null);
  } else {
    openRowToasts.set(messageId, left);
  }
}

/**
 * Shows a toast about this message's delete (not the Undo toast), telling its
 * row (which keeps clear of it) while it shows. While the Undo toast shows it
 * waits for it to go, so it never pushes out a delete still waiting; by then
 * another server may show, which has none of its rows: it is dropped.
 */
function showRowToast(messageId: string, serverId: string | null, show: (options: ToastOptions) => string): void {
  const open = () => {
    holdRowClear(messageId);
    show({ contentClassName: MESSAGE_DELETE_UNDO_TOAST_CLASS, onClose: () => releaseRowClear(messageId) });
  };
  if (undoToast) heldToasts.push({ serverId, open });
  else open();
}

let leaveListenersInstalled = false;

/** Whether a delete for everyone confirmed at `nowMs` must skip the wait (its window ends before the request would arrive). */
export function sendsDeleteAtOnce(message: Pick<Message, "createdAt">, scope: MessageDeleteScope, nowMs: number): boolean {
  if (scope !== "everyone") return false;
  const until = mutableUntilOf(message);
  if (!until) return false;
  return Date.parse(until) - nowMs <= MESSAGE_DELETE_UNDO_MS + MESSAGE_DELETE_SEND_MARGIN_MS;
}

function currentServerId(): string | null {
  return useServerStore.getState().current?.id ?? null;
}

/** Confirmed in the dialog: change this device now, send after the Undo toast (or at once near the window's end). */
export function startMessageDelete(
  message: Message,
  scope: MessageDeleteScope,
  context: DeleteContext,
  nowMs: number = Date.now(),
): void {
  if (undoToast?.items.has(message.id)) return;
  const { toast, formatMessage } = context;
  const serverId = currentServerId();
  applyLocally(message, scope, nowMs);
  if (sendsDeleteAtOnce(message, scope, nowMs)) {
    // The Undo toast stays for the others; this one can't be undone, and its row's notice says it.
    if (!undoToast) showRowToast(message.id, serverId, (options) => toast.info(formatMessage({ id: "message.delete.doneTitle" }), { ...options, icon: false }));
    void send({ message, scope, serverId, deadline: null }, context, false);
    return;
  }
  installLeaveListeners();
  // Another window's toasts (a provider of its own) can't take this one: those deletes go now.
  if (undoToast && undoToast.toast !== toast) flushAllMessageDeletes(false);
  undoToast ??= { ...context, id: `message-delete-undo-${++undoToastSeq}`, items: new Map() };
  undoToast.formatMessage = formatMessage;
  undoToast.items.set(message.id, { message, scope, serverId, deadline: deadlineFor(message, scope, nowMs) });
  holdRowClear(message.id);
  showUndoToast(undoToast);
}

/** A delete for everyone goes on its own this long before its window ends (null: it has no window, or none we can wait for). */
function deadlineFor(message: Message, scope: MessageDeleteScope, nowMs: number): ReturnType<typeof setTimeout> | null {
  if (scope !== "everyone") return null;
  const until = mutableUntilOf(message);
  if (!until) return null;
  const delayMs = Math.max(0, Date.parse(until) - MESSAGE_DELETE_SEND_MARGIN_MS - nowMs);
  if (delayMs > MAX_TIMEOUT_MS) return null;
  return setTimeout(() => flushMessageDelete(message.id), delayMs);
}

/**
 * Shows the Undo toast, or changes the one showing (the same id): its title
 * counts what it holds, and its time starts again.
 */
function showUndoToast(group: UndoToast): void {
  const { toast, formatMessage, items, id } = group;
  const count = items.size;
  const only = count === 1 ? [...items.values()][0] : null;
  const title = only
    ? formatMessage({ id: only.scope === "everyone" ? "message.delete.doneTitle" : "message.delete.doneForMeTitle" })
    : formatMessage({ id: "message.delete.doneManyTitle" }, { count });
  // No icon: it confirms what the person just did and offers Undo (DS Toast: the icon is optional).
  toast.info(title, {
    id,
    contentClassName: MESSAGE_DELETE_UNDO_TOAST_CLASS,
    icon: false,
    timeout: MESSAGE_DELETE_UNDO_MS,
    action: {
      label: formatMessage({ id: "message.delete.undo" }),
      onClick: () => undoAllMessageDeletes(),
    },
    // Gone (its time is up, closed, swiped, pushed out by another toast): the wait is over.
    onClose: () => {
      if (undoToast?.id === id) flushAllMessageDeletes(false);
    },
  });
}

/** Whether this message's delete is still waiting for its Undo. */
export function isMessageDeletePending(messageId: string): boolean {
  return undoToast?.items.has(messageId) ?? false;
}

/** Takes one waiting delete out of the toast, which then counts one fewer (or closes with the last). */
function take(messageId: string): PendingDelete | null {
  const group = undoToast;
  const entry = group?.items.get(messageId);
  if (!group || !entry) return null;
  group.items.delete(messageId);
  if (entry.deadline) clearTimeout(entry.deadline);
  releaseRowClear(messageId);
  if (group.items.size === 0) closeUndoToast(group);
  else showUndoToast(group);
  return entry;
}

/** Every waiting delete, the toast closed. */
function takeAll(): { entries: PendingDelete[]; context: DeleteContext } | null {
  const group = undoToast;
  if (!group) return null;
  const entries = [...group.items.values()];
  group.items.clear();
  for (const entry of entries) {
    if (entry.deadline) clearTimeout(entry.deadline);
    releaseRowClear(entry.message.id);
  }
  closeUndoToast(group);
  return { entries, context: group };
}

/** The Undo toast goes; our toasts that waited for it show now. */
function closeUndoToast(group: UndoToast): void {
  if (undoToast !== group) return;
  undoToast = null;
  group.toast.dismiss(group.id);
  const held = heldToasts;
  heldToasts = [];
  for (const { serverId, open } of held) {
    if (currentServerId() === serverId) open();
  }
}

/** Undo: nothing was sent; the rows come back on this device. */
export function undoAllMessageDeletes(): void {
  const taken = takeAll();
  if (!taken) return;
  for (const entry of taken.entries) restoreLocally(entry.message, entry.scope);
  returnFocusToRestoredRow(taken.entries.map((entry) => entry.message.id).reverse());
}

/** Undo one waiting delete: its row comes back on this device; the toast keeps the others. */
export function undoMessageDelete(messageId: string): void {
  const entry = take(messageId);
  if (!entry) return;
  restoreLocally(entry.message, entry.scope);
  returnFocusToRestoredRow([entry.message.id]);
}

/** This one's wait is over (its window about to end): send it now (nothing waiting: nothing). */
export function flushMessageDelete(messageId: string, leaving = false): void {
  const context = undoToast;
  const entry = take(messageId);
  if (!entry || !context) return;
  void send(entry, context, leaving);
}

/** The wait is over for all (the toast went, the page is going away, the session ends): every waiting delete goes now. */
export function flushAllMessageDeletes(leaving: boolean): void {
  const taken = takeAll();
  if (!taken) return;
  for (const entry of taken.entries) void send(entry, taken.context, leaving);
}

/**
 * Signing out: the waiting deletes go now, before the session is cleared
 * (each request reads the token as it is made), to the server each was made
 * on, as requests that outlive what follows. Then this device forgets what it
 * showed as deleted and the toasts waiting to show: the next account in this
 * tab (on the same server, maybe) sees none of it, and whatever those requests
 * answer changes nothing here. Never stops the sign-out.
 */
export function endMessageDeletesForSignOut(): void {
  try {
    flushAllMessageDeletes(true);
  } catch {
    // The sign-out goes on; a delete that couldn't go leaves its message as the server has it.
  }
  session += 1;
  heldToasts = [];
  openRowToasts.clear();
  forgetLocalMessageDeletes();
}

function installLeaveListeners(): void {
  if (leaveListenersInstalled || typeof window === "undefined") return;
  leaveListenersInstalled = true;
  window.addEventListener("pagehide", () => flushAllMessageDeletes(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAllMessageDeletes(true);
  });
}

/** How many frames a restored row has to show again (a row hidden for me mounts again) before focus gives up on it. */
const RESTORED_ROW_FOCUS_FRAMES = 10;

/** Focus nothing holds: on the page itself, or on a toast (the Undo's, about to go). */
function focusIsLost(doc: Document): boolean {
  const active = doc.activeElement;
  return !active || active === doc.body || active.closest("[data-slot='toast']") !== null;
}

/**
 * The rows are back (Undo, a refusal): focus left with nothing goes to one,
 * in place (no scroll), as a located message takes it (tabIndex -1; its More
 * actions is the next Tab): the first of `messageIds` (newest first) that
 * shows. Focus somewhere else (the composer) stays. Rows that do not show
 * again (their list scrolled away) take nothing.
 */
function returnFocusToRestoredRow(messageIds: readonly string[]): void {
  if (messageIds.length === 0 || typeof document === "undefined" || typeof requestAnimationFrame === "undefined") return;
  let frames = RESTORED_ROW_FOCUS_FRAMES;
  const attempt = () => {
    if (!focusIsLost(document)) return;
    const row = messageIds.map((id) => document.getElementById(`message-${id}`)).find((element) => element !== null);
    if (!row) {
      if (frames-- > 0) requestAnimationFrame(attempt);
      return;
    }
    if (row.tabIndex < 0 && !row.hasAttribute("tabindex")) row.setAttribute("tabindex", "-1");
    row.focus({ preventScroll: true });
  };
  // After the restore renders: a row hidden for me mounts again.
  requestAnimationFrame(attempt);
}

function applyLocally(message: Message, scope: MessageDeleteScope, nowMs: number): void {
  if (scope === "everyone") markDeletedForEveryoneLocally(message.id, new Date(nowMs).toISOString());
  else markHiddenForMe(message.id);
}

function restoreLocally(message: Message, scope: MessageDeleteScope): void {
  if (scope === "everyone") clearDeletedForEveryoneLocally(message.id);
  else clearHiddenForMe(message.id);
}

async function send(
  { message, scope, serverId }: PendingDelete,
  { toast, formatMessage }: DeleteContext,
  leaving: boolean,
): Promise<void> {
  // Its outcome shows only where it was made: another server (switched to, or signed out meanwhile) has none of its rows,
  // and after a sign-out not even the same server (the next account's).
  const sentIn = session;
  const sameSession = () => session === sentIn;
  const shownHere = () => sameSession() && currentServerId() === serverId;
  try {
    if (scope === "me") {
      const hidden = await hideMessageForMe(message.id, { leaving, serverId });
      if (shownHere()) applyMessageHiddenForMe({ ...hidden, channelId: hidden.channelId || message.channelId });
      return;
    }
    const result = await deleteMessageForEveryone(message.id, { leaving, serverId });
    // `deletedAt` alone turns the row into its notice: `deletedByOf` reads a
    // message without `deletedBy` that its assistant didn't send (the only
    // kind offered here) as deleted by its author; `message:updated` brings
    // the server's `deletedBy` to every client.
    if (shownHere()) {
      applyLocalMessagePatch(
        { id: message.id, channelId: message.channelId, deletedAt: result.deletedAt },
        // The row may have scrolled out of every mounted list meanwhile; `message:updated` still lands.
        { source: "other", expectHit: false },
      );
    }
    if (sameSession()) clearDeletedForEveryoneLocally(message.id);
    // No receipt toast afterwards (Artea a9739133: the "agents may have seen it" receipt is gone).
  } catch (error) {
    if (!sameSession()) return;
    restoreLocally(message, scope);
    if (!shownHere()) return;
    returnFocusToRestoredRow([message.id]);
    const refusal = error instanceof MessageMutationError ? error.refusal : "unknown";
    // The row is back: it keeps clear of the toast that says why.
    if (scope === "everyone" && refusal === "message_mutation_window_expired") {
      const minutes = mutationWindowMinutes(message) ?? DEFAULT_WINDOW_MINUTES;
      showRowToast(message.id, serverId, (options) => toast.warning(formatMessage({ id: "message.delete.windowExpired" }, { minutes }), options));
    } else {
      const id = scope === "everyone" ? "message.delete.failed" : "message.delete.forMeFailed";
      showRowToast(message.id, serverId, (options) => toast.error(formatMessage({ id }), options));
    }
  }
}
