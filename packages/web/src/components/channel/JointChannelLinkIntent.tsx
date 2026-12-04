import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useServerStore } from "../../store/serverStore";
import { CreateChannelDialog } from "./DeferredCreateChannelDialog";
import { useExternalChannelCreateAccess } from "./externalInvites";

/**
 * Feature-owned link intent, available even when a sidebar is hidden:
 * `?dialog=create-joint-channel` (announcement CTAs) opens Create Channel with
 * External chosen (design v5.0 E1: the old Create Joint Channel dialog is
 * gone), for whoever Create Channel offers External to.
 */
export default function JointChannelLinkIntent() {
  const location = useLocation();
  const navigate = useNavigate();
  const serverId = useServerStore((state) => state.current?.id);
  const canOpen = useExternalChannelCreateAccess();
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const close = useCallback(() => setOpenedFor(null), []);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (query.get("dialog") !== "create-joint-channel") return;
    query.delete("dialog");
    navigate({ pathname: location.pathname, search: query.toString(), hash: location.hash }, { replace: true });
    if (serverId) setOpenedFor(serverId);
  }, [location.search, location.pathname, location.hash, navigate, serverId]);
  if (openedFor !== serverId || !canOpen) return null;
  return <CreateChannelDialog prefilledVisibility="external" inviteEntry="link" onClose={close} />;
}
