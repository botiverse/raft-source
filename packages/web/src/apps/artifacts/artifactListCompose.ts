import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { ArtifactCommentPlace } from "@botiverse/raft-shared";

import { useMediaQuery } from "../../hooks/effectPrimitives";

import { useArtifactComments } from "./ArtifactCommentsContext";
import type { ArtifactCommentTarget } from "./ArtifactCommentsContext";
import { TOUCH_QUERY } from "./ArtifactReviewContext";

/** The list's foot box's own target: the whole Artifact. */
export const LIST_ON_ARTIFACT: ArtifactCommentTarget = { scope: "artifact" };

/**
 * The comment list's foot box (ListComposer in ArtifactCommentsPanel): words handed to it. It always posts on the whole
 * Artifact (LIST_ON_ARTIFACT; #proj-workspace:#250: no target picker); a file or a place is commented on from the page.
 */
export interface ArtifactListComposeState {
  /**
   * Words for it (Doesn't display well here's lines, #proj-workspace:#243), new for each ask (`key`),
   * the box putting each in once; null once the list closes. While set, the foot box is there in
   * comment mode too.
   */
  compose: { key: number; text: string; write?: true } | null;
  /**
   * Open the list (the phone's comments sheet), as Show All Comments does, with its foot box focused,
   * `text` after the words it holds (useArtifactDisplayReport).
   */
  composeInList: (text: string) => void;
  /**
   * Open the list with its foot box empty and focused, to write a comment on the whole Artifact:
   * the header's Comment button where the page has no block to pick (#proj-workspace:#323). Asked
   * for by the person, so on touch too (the keyboard is what they asked for).
   */
  writeInList: () => void;
}

/** ArtifactListComposeProvider's. */
export const ArtifactListComposeContext = createContext<ArtifactListComposeState | null>(null);

export function useArtifactListCompose(): ArtifactListComposeState | null {
  return useContext(ArtifactListComposeContext);
}

/**
 * The phone's comments sheet's first focus (its `initialFocus`): the foot box, in the sheet's content
 * (`sheetRef`), where the list was opened to write in it (`compose`); else the sheet's own default.
 * Never the box on touch for words handed in (focus plan rule 5: a focused field opens the keyboard
 * over half the sheet; the person taps into it to write), as ArtifactFilterCombobox's list; on touch
 * too where the person asked to write (`writeInList`).
 */
export function useListComposeFocus(): { sheetRef: RefObject<HTMLDivElement | null>; initialFocus: () => HTMLElement | true } {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const compose = useArtifactListCompose()?.compose ?? null;
  const composing = compose !== null;
  const writing = compose?.write === true;
  const coarse = useMediaQuery(TOUCH_QUERY);
  const initialFocus = useCallback(
    () => (composing && (!coarse || writing) ? sheetRef.current?.querySelector<HTMLElement>("[data-testid='artifact-list-composer'] textarea") ?? true : true),
    [composing, writing, coarse],
  );
  return { sheetRef, initialFocus };
}

/**
 * Where in the page the reader is, for the list's foot box, a comment on the whole Artifact (Porthole P155): asked of
 * the frame (`annotations.place()`) as the box opens and again each time it is focused (the header's Comment, the
 * person coming back to it after reading on), the last answer kept for the post or the draft. `ask` is the box's
 * focus handler; `place` reads what was last told (null: nothing, no frame, an older shell).
 */
export function useWholePagePlace(): { ask: () => void; place: () => ArtifactCommentPlace | null } {
  const pagePlace = useArtifactComments()?.pagePlace ?? null;
  const told = useRef<ArtifactCommentPlace | null>(null);
  // Only the newest ask's answer counts: an older one may come after it.
  const asks = useRef(0);
  const ask = useCallback(() => {
    if (!pagePlace) return;
    asks.current += 1;
    const asked = asks.current;
    void pagePlace().then((place) => {
      if (asked === asks.current) told.current = place;
    });
  }, [pagePlace]);
  useEffect(() => {
    ask();
  }, [ask]);
  const place = useCallback(() => told.current, []);
  return { ask, place };
}
