import type { IntlShape } from "react-intl";

type FormatMessage = IntlShape["formatMessage"];

export interface ClipboardTarget {
  view?: Window | null;
}

export function clipboardViewOf(target: ClipboardTarget | undefined): Window {
  return target?.view ?? globalThis.window;
}

export async function copyTextToClipboard(
  text: string,
  formatMessage?: FormatMessage,
  target?: ClipboardTarget,
): Promise<void> {
  const view = clipboardViewOf(target);
  const clipboard = view === globalThis.window ? navigator.clipboard : view.navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Refused (some Android WebViews do): the fallback below.
    }
  }
  // Fallback for older WebKit / non-secure contexts, and where writeText was
  // refused. Insert a hidden textarea, select its contents, run
  // document.execCommand("copy"). This is intentionally minimal.
  const doc = view === globalThis.window ? document : view.document;
  const ta = doc.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  doc.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    if (!doc.execCommand("copy")) {
      throw new Error(
        formatMessage
          ? formatMessage({ id: "message.share.clipboardRejected" })
          : "Couldn't copy. Try again.",
      );
    }
  } finally {
    ta.remove();
  }
}
