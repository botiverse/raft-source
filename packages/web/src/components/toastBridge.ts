import type { LocalizedToastData } from "./LocalizedToastProvider";

/**
 * A module-scoped handle on the app's toast manager.
 *
 * Surfaces that must report a failure but are also rendered without a provider
 * (tests, and the odd non-app mount) cannot call `useToastManager()` — the hook
 * throws outside `<Toast.Provider>`. `LocalizedToastProvider` registers the
 * live manager here once, and everyone else reports through `showToast`, which
 * simply does nothing when no provider is mounted.
 */
type BridgedToast = {
  title: string;
  description?: string;
  type?: string;
  /** "high" announces it assertively (an error that interrupts). */
  priority?: "high" | "low";
  /** One button on the toast, e.g. "Retry". */
  actionProps?: { children: string; onClick: () => void };
  /** LocalizedToastProvider's extras, e.g. the person a toast is about. */
  data?: LocalizedToastData;
  /** Milliseconds before it closes; see `toastTimeout` for the default. 0: it stays until closed. */
  timeout?: number;
  /** Called once when it starts to close: by its timeout, a swipe, Esc, `closeToast`, or a newer toast replacing it. */
  onClose?: () => void;
};
type ToastManager = {
  add: (toast: BridgedToast) => string | void;
  close?: (id: string) => void;
  update?: (id: string, toast: Partial<BridgedToast>) => void;
  /** The toasts the manager holds now (Base UI's useToastManager), a closing one with transitionStatus "ending". */
  toasts?: ReadonlyArray<{ id: string; transitionStatus?: string; limited?: boolean }>;
};

/**
 * Raft DS › Toast (raft-ui 0.28): a toast closes after 5 seconds, or after 8
 * when it has an action or reports an error, so there is time to read it and
 * act. raft-ui's `toast.*` applies the 8 itself; a toast added to the manager
 * directly (as `showToast` does) gets only the provider's 5, so the longer
 * time is set here.
 */
export const TOAST_ACTION_TIMEOUT_MS = 8_000;
/** The provider's own timeout (raft-ui 0.28), which a toast changed in place must restate (updateToast). */
export const TOAST_DEFAULT_TIMEOUT_MS = 5_000;

export function toastTimeout({ hasAction, type }: { hasAction: boolean; type?: string }): number | undefined {
  return hasAction || type === "error" ? TOAST_ACTION_TIMEOUT_MS : undefined;
}

let manager: ToastManager | null = null;
/** Each open object window's own toast manager (features/objectWindows), by its document. */
const objectWindowManagers = new Map<Document, ToastManager>();

export function setToastManager(next: ToastManager | null): void {
  manager = next;
}

/**
 * An object window's toast manager (its own viewport, in its own document):
 * a toast shown while that window has the focus shows there, where the person
 * is, not in the main window behind. Returns the unregister.
 */
export function registerObjectWindowToastManager(doc: Document, next: ToastManager): () => void {
  objectWindowManagers.set(doc, next);
  return () => {
    if (objectWindowManagers.get(doc) === next) objectWindowManagers.delete(doc);
  };
}

/** The focused object window's manager, else the app's. */
function currentManager(): ToastManager | null {
  for (const [doc, objectWindowManager] of objectWindowManagers) {
    if (doc.hasFocus()) return objectWindowManager;
  }
  return manager;
}

/** Shows `toast`; its id (for `closeToast`), or null with no provider mounted. */
export function showToast(toast: BridgedToast): string | null {
  const target = currentManager();
  if (!target) return null;
  const timeout = toast.timeout ?? toastTimeout({ hasAction: Boolean(toast.actionProps), type: toast.type });
  // An error toast's trace id is added where every toast renders (LocalizedToastProvider).
  return target.add(timeout === undefined ? toast : { ...toast, timeout }) ?? null;
}

/** Closes a toast `showToast` showed, before its time (its action no longer means anything); null does nothing. */
export function closeToast(id: string | null | undefined): void {
  if (!id) return;
  // Wherever it was shown: a manager closes only a toast of its own.
  manager?.close?.(id);
  for (const objectWindowManager of objectWindowManagers.values()) objectWindowManager.close?.(id);
}

/**
 * Closes every toast showing in `doc`'s viewport (an object window's own, else the app's): the person pressed in a
 * built-in browser page the toasts covered (useNativeViewPlaceholder.ts).
 */
export function closeToastsIn(doc: Document): void {
  const target = objectWindowManagers.get(doc) ?? manager;
  for (const toast of target?.toasts ?? []) {
    if (toast.transitionStatus !== "ending") target?.close?.(toast.id);
  }
}

/**
 * Changes a toast `showToast` showed, in place (a running download's toast becoming its result, #proj-desktop:#58):
 * the whole content is replaced (a field `toast` leaves out goes), and its timeout starts over from now. A toast no
 * longer shown (closed, or replaced by a newer one) stays closed: the caller knows from its `onClose`.
 */
export function updateToast(id: string | null | undefined, toast: BridgedToast): void {
  if (!id) return;
  const timeout = toast.timeout ?? toastTimeout({ hasAction: Boolean(toast.actionProps), type: toast.type }) ?? TOAST_DEFAULT_TIMEOUT_MS;
  const { onClose: _onClose, ...content } = toast;
  // Wherever it was shown: a manager changes only a toast of its own.
  for (const target of [manager, ...objectWindowManagers.values()]) {
    target?.update?.(id, { description: undefined, actionProps: undefined, data: undefined, priority: undefined, ...content, timeout });
  }
}

/** Whether a toast other than `id` shows now (in the app's viewport or an object window's). */
export function isOtherToastShowing(id: string | null | undefined): boolean {
  for (const target of [manager, ...objectWindowManagers.values()]) {
    if (target?.toasts?.some((each) => each.id !== id && each.transitionStatus !== "ending" && !each.limited)) return true;
  }
  return false;
}

/** True while the app's toast viewport is mounted, so a toast shown now is seen. */
export function hasToastManager(): boolean {
  return manager !== null;
}
