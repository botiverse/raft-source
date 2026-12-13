import { useLayoutEffect } from "react";
import { createIntl, createIntlCache } from "react-intl";
import type { IntlShape } from "react-intl";

import { useAppNavigate } from "../../hooks/useAppNavigate";
import { DEFAULT_LOCALE } from "../../i18n/locale";
import { shownLocaleMessages } from "../../i18n/messages";
import { useChannelDetailsRequestLocation } from "../channelDetailsRequest";
import { registerLegacyOpener } from "../openObject";
import { openFileLegacy } from "./fileOpener";
import { openPanelLegacy } from "./panelOpener";
import type { PanelOpenerNav } from "./panelOpener";
import { openThreadLegacy } from "./threadOpener";

/**
 * Today's openers for the shell's own kinds (file, thread, panel), registered
 * with openObject when this module loads (MainLayout imports it), so they are
 * in place before any component's effect can open something. Task, page and
 * Artifact register their own, from their modules.
 */

const intlCache = createIntlCache();

/** The shown language's formatter, as a component's useIntl gives it (the thread window limit toast). */
function shownFormatMessage(): IntlShape["formatMessage"] {
  const { locale, messages } = shownLocaleMessages();
  return createIntl({ locale, defaultLocale: DEFAULT_LOCALE, messages }, intlCache).formatMessage;
}

/** The router's navigation, which only exists inside React: handed in by useShellLegacyOpeners. */
let panelNav: PanelOpenerNav | null = null;

registerLegacyOpener("file", openFileLegacy);
registerLegacyOpener("thread", (ref, opts) => openThreadLegacy(ref, opts, shownFormatMessage()));
registerLegacyOpener("panel", (ref) => {
  if (panelNav) return openPanelLegacy(ref, panelNav);
  if (import.meta.env.DEV) console.error("openObject: a panel opened before MainLayout mounted", ref);
  return false;
});

/**
 * Hands the router's navigation to the panel opener while the signed-in app
 * (MainLayout) is mounted. A layout effect: in place before any passive
 * effect of the tree opens a panel. Also ties a channel details request to
 * the address its navigation lands on (channelDetailsRequest).
 */
export function useShellLegacyOpeners(): void {
  const nav = useAppNavigate();
  useChannelDetailsRequestLocation();
  useLayoutEffect(() => {
    panelNav = nav;
    return () => {
      if (panelNav === nav) panelNav = null;
    };
  }, [nav]);
}
