import { useEffect, useState } from "react";

/**
 * How long a tab's page loads before its icon becomes a spinner (#proj-workspace:#436, Kirby). Back / Forward reloads
 * the page (Electron keeps no back-forward cache), and the old page stays on screen until the new one paints, so a
 * spinner for a load that short only blinks the icon. Not the design system's 1 s: here the spinner is the only
 * answer to a click, and a second of nothing reads as a missed click.
 */
export const TAB_SPINNER_DELAY_MS = 300;

/**
 * Whether the tab shows its spinner: once its load has gone on for TAB_SPINNER_DELAY_MS, timed again from each new
 * document it starts (`loadStart`) while not shown yet; off the moment the load ends. One already shown stays on
 * through the next document's start, so the icon does not blink back to the favicon in between.
 */
export function useTabSpinner(loading: boolean, loadStart: number | undefined): boolean {
  const [shown, setShown] = useState(false);
  // The load ended: the next one waits again.
  if (!loading && shown) setShown(false);
  useEffect(() => {
    if (!loading || shown) return;
    // The delay itself: nothing shows for a load shorter than it.
    const timer = window.setTimeout(() => setShown(true), TAB_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading, loadStart, shown]);
  return loading && shown;
}
