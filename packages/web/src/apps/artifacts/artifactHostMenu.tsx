import { useIntl } from "react-intl";
import { Monitor, PictureInPicture2 } from "lucide-react";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@botiverse/raft-ui";

import { hostMenuItems } from "../../embed";
import type { HostMenuItem } from "../../embed";
import { artifactHostMenuShown, requestArtifactHostAction } from "./artifactPageOpening";
import { useHostDesktop } from "./artifactPhoneTalkContext";

/**
 * The Artifact page's ⋯ items in the App, where the App declared `desktop-mode` and/or `float-window`
 * (`hostMenu`, embed.ts; #proj-mobile:#366 removed the temporary 1.30 `open-in-browser` exception):
 * placed next to Report a display problem in ⋯, asking the App through `#host=<item>`.
 */
export function ArtifactHostMenuItems() {
  if (!artifactHostMenuShown()) return null;
  return <HostMenuGroup items={hostMenuItems()} />;
}

const askDesktopMode = () => requestArtifactHostAction("desktop-mode");
const askFloatWindow = () => requestArtifactHostAction("float-window");

function HostMenuGroup({ items }: { items: readonly HostMenuItem[] }) {
  const { formatMessage } = useIntl();
  const desktop = useHostDesktop();
  const hasDesktopMode = items.includes("desktop-mode");
  const hasFloatWindow = items.includes("float-window");
  if (!hasDesktopMode && !hasFloatWindow) return null;
  return (
    <>
      {hasDesktopMode && (
        <DropdownMenuCheckboxItem
          checked={desktop}
          onCheckedChange={askDesktopMode}
          closeOnClick
          data-testid="artifact-page-menu-host-desktop-mode"
        >
          <Monitor />
          {formatMessage({ id: "artifacts.page.hostDesktopMode" })}
        </DropdownMenuCheckboxItem>
      )}
      {hasFloatWindow && (
        <DropdownMenuItem
          onClick={askFloatWindow}
          data-testid="artifact-page-menu-host-float-window"
        >
          <PictureInPicture2 />
          {formatMessage({ id: "artifacts.page.hostFloatWindow" })}
        </DropdownMenuItem>
      )}
    </>
  );
}
