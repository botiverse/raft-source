import { lazyPanel } from "../boot/deferredUi";

// The public page's settings and release notes. Lazy like the member layout's:
// they are most of the settings code, and a visitor who only reads never
// opens them. A failed download shows Try again in their place (lazyPanel).
// Here, not in PublicServerPage, which is at its module-shape line cap.
export const ReleaseNotesPanel = lazyPanel(() => import("../components/settings/ReleaseNotesPanel"));
export const SettingsPanel = lazyPanel(() => import("../components/settings/SettingsPanel").then((m) => ({ default: m.SettingsPanel })));
