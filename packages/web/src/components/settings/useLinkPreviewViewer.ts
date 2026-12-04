import { useAuthStore } from "../../store/authStore";
import { linkPreviewViewerKey } from "../../store/linkPreviewConsentStore";
import { useServerStore } from "../../store/serverStore";

/**
 * Whose link-preview answers on which Server (the stores' key), and `known` once both are. Read by
 * an installed App's switch (LinkPreviewConsents) and Settings › App authorizations'
 * (LinkPreviewSwitches).
 */
export function useLinkPreviewViewer() {
  const viewer = useAuthStore((s) => s.user?.id);
  const serverId = useServerStore((s) => s.current?.id);
  return { viewerKey: linkPreviewViewerKey(viewer, serverId), known: Boolean(viewer && serverId) };
}
