import { useEffect, useState } from "react";
import { COMPOSER_LIVE_MARKDOWN_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { importHandledLocally } from "../../utils/dynamicImportRecovery";

export type LiveMarkdownModule = typeof import("./liveMarkdownEditor");

let loadedModule: LiveMarkdownModule | null = null;
let loading: Promise<LiveMarkdownModule> | null = null;

/**
 * The live Markdown editor's code (#triage:#671), fetched the first time it is
 * wanted (Tenny's condition 7: on opening the expanded composer, never at
 * boot); null until it is in, while the textarea stays.
 */
function useLiveMarkdownModule(wanted: boolean): LiveMarkdownModule | null {
  const [module, setModule] = useState(loadedModule);
  useEffect(() => {
    if (!wanted || module) return;
    let current = true;
    // A failed load keeps the textarea (and is tried again on the next expand), not the app-wide refresh prompt.
    loading ??= importHandledLocally(() => import("./liveMarkdownEditor")).then((loaded) => (loadedModule = loaded));
    loading.then((loaded) => { if (current) setModule(loaded); }, () => { loading = null; });
    return () => { current = false; };
  }, [module, wanted]);
  return wanted ? module : null;
}

/**
 * Whether the composer's field is the live Markdown editor: the expanded
 * composer with `composer_live_markdown_v0` on, on a device whose main
 * pointer is fine (phones and tablets keep the textarea until their input
 * methods are tested, Tenny's condition 6), with one text field (a quote
 * reply's segments stay textareas), once its code is in.
 */
export function useComposerLiveMarkdown({ expanded, segmented, plainText, ownerWindow }: {
  expanded: boolean;
  segmented: boolean;
  plainText: boolean;
  ownerWindow: Window;
}): LiveMarkdownModule | null {
  const { enabled } = useServerFeatureFlag(COMPOSER_LIVE_MARKDOWN_FLAG_KEY);
  const finePointer = ownerWindow.matchMedia?.("(pointer: fine)")?.matches === true;
  return useLiveMarkdownModule(enabled && expanded && finePointer && !segmented && !plainText);
}
