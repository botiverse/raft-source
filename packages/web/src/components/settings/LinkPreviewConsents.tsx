import { useEffect, useId } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Link } from "lucide-react";
import { ListRow, ListRowBody, ListRowDescription, ListRowIcon, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { ImmediateSaveStatus } from "./ImmediateSetting";
import { useLinkPreviewSwitch } from "./useLinkPreviewSwitch";
import { useLinkPreviewViewer } from "./useLinkPreviewViewer";
import { findLinkPreviewChoice, useLinkPreviewChoicesStore } from "../../store/linkPreviewChoicesStore";
import type { LinkPreviewChoice } from "../../store/linkPreviewChoicesStore";

// An installed App's link-preview switch (LinkPreviewAppSwitch): the viewer's
// own answer to the first-view prompt on this Server for that App
// (docs/development/app-link-previews.md#first-view-prompt). Settings › App
// authorizations shows every App's answer as a switch (LinkPreviewSwitches);
// both read one list (linkPreviewChoicesStore). Settings › Applications' Link
// Previews row and its Manage dialog were removed with that tab
// (#wg-apps-ux:#32).

function useLinkPreviewChoicesLoad(viewerKey: string) {
  return useLinkPreviewChoicesStore((s) => s.byViewer[viewerKey]);
}

/**
 * The viewer's own link previews for one installed App, as a row of that
 * App's "What it does in Raft" under "Only for you" (App detail v6): what the
 * previews are, what turning them on sends the App, and a switch that
 * applies at once (on is Allow, off is Revoke, on the same list as Settings ›
 * App authorizations). When a change fails the switch goes back and the row says
 * so. Nothing when the viewer hasn't answered for this App: no endpoint says
 * whether an App has link previews before someone is asked, so the row shows
 * only for an App the viewer was asked about. `frame` draws the group around
 * the row, so the group goes with it.
 */
export function LinkPreviewAppSwitch({ appId, appName, frame }: {
  appId: string;
  appName: string;
  frame: (row: ReactNode) => ReactNode;
}) {
  const { viewerKey, known } = useLinkPreviewViewer();
  const load = useLinkPreviewChoicesLoad(viewerKey);

  // App authorizations reads the list; read it here only if nobody has.
  useEffect(() => {
    if (!known) return;
    const store = useLinkPreviewChoicesStore.getState();
    if (!store.byViewer[viewerKey]) void store.read(viewerKey);
  }, [known, viewerKey]);

  const choice = load?.kind === "ready" ? findLinkPreviewChoice(load.choices, appId) : null;
  if (!choice) return null;
  return frame(<LinkPreviewAppSwitchRow choice={choice} viewerKey={viewerKey} appId={appId} appName={appName} />);
}

/** The row itself: the same switch as Settings › App authorizations' (useLinkPreviewSwitch), in the detail's words. */
function LinkPreviewAppSwitchRow({ choice, viewerKey, appId, appName }: {
  choice: LinkPreviewChoice;
  viewerKey: string;
  appId: string;
  appName: string;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const statusId = useId();
  const { checked, saving, feedback, onCheckedChange } = useLinkPreviewSwitch(choice, viewerKey);
  return (
    <ListRow variant="plain" interactive={false} data-testid="link-preview-app-choice" data-link-preview-app={appId} data-link-preview-choice={choice.kind}>
      <ListRowIcon><Link /></ListRowIcon>
      <ListRowBody>
        <ListRowTitle id={titleId}>{formatMessage({ id: "settings.linkPreviews.title" })}</ListRowTitle>
        <ListRowDescription wrap>{formatMessage({ id: "apps.detail.inRaft.linkPreviews.description" }, { app: appName })}</ListRowDescription>
        <ImmediateSaveStatus id={statusId} feedback={feedback} testId="link-preview-app-switch-status" />
      </ListRowBody>
      <Switch
        checked={checked}
        disabled={saving}
        onCheckedChange={onCheckedChange}
        aria-labelledby={titleId}
        aria-describedby={statusId}
        data-testid="link-preview-app-switch"
      />
    </ListRow>
  );
}
