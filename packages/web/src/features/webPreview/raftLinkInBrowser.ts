import { raftPermalinkHostnames } from "../../store/raftAppHosts";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { openInSystemBrowser } from "../objectWindows/systemBrowser";
import { linkIntentOf, routeShellLink } from "./webLinkRouting";

/**
 * A link to one of Raft's own pages that opens by its own click, not through WebLinkRouter (a message link's chip,
 * an Artifact's chip): Cmd/Ctrl/Alt with the click sends it to the system browser, as every link (routeLink; raft-design
 * navigation.md, How links open, step 1; #proj-workspace:#514), with its own address (`href`, the public https one a
 * person opens signed in). True where it went there, its default prevented: the caller opens nothing. False for any
 * other click, outside Raft Desktop, or on a shell with no system browser call: the caller opens it as before.
 */
export function openRaftLinkInSystemBrowser(
  event: { type: string; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void },
  href: string,
): boolean {
  if (linkIntentOf(event) !== "browser") return false;
  const { outcome } = routeShellLink(href, "browser", null, { raftHostnames: raftPermalinkHostnames(), browser: Boolean(getDesktopBridge()?.webPreview) });
  if (outcome.kind !== "system-browser" || !openInSystemBrowser(href)) return false;
  event.preventDefault();
  return true;
}
