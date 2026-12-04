import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { deferredDialog } from "../../boot/deferredUi";
import { useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";

const SendPromptDialog = deferredDialog(() => import("./SendPromptDialog").then((module) => ({ default: module.SendPromptDialog })));

/** The longest prompt a link may carry; the announcement href limit (2048) is lower anyway. */
const MAX_PROMPT_LENGTH = 4000;

/**
 * Link intent, as ExternalAgentLinkIntent: `?dialog=send-prompt&prompt=<text>`
 * on any page opens the send-prompt dialog for the Server open now
 * (#wg-announcement:#40; announcement buttons use it). Both params are removed
 * at once, so a reload or Back doesn't open it again. No prompt, no dialog.
 */
export function SendPromptLinkIntent() {
  const location = useLocation();
  const navigate = useNavigate();
  const serverId = useServerStore((state) => state.current?.id);
  // The dialog picks its suggested agent once, on mount: wait for the first agent list (cold start from a link).
  const agentsLoading = useAgentStore((state) => state.loading);
  const [opened, setOpened] = useState<{ serverId: string; prompt: string } | null>(null);
  const close = useCallback(() => setOpened(null), []);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (query.get("dialog") !== "send-prompt") return;
    const prompt = (query.get("prompt") ?? "").slice(0, MAX_PROMPT_LENGTH);
    query.delete("dialog");
    query.delete("prompt");
    navigate({ pathname: location.pathname, search: query.toString(), hash: location.hash }, { replace: true });
    if (serverId && prompt.trim()) setOpened({ serverId, prompt });
  }, [location.search, location.pathname, location.hash, navigate, serverId]);
  if (!opened || opened.serverId !== serverId || agentsLoading) return null;
  return <SendPromptDialog prompt={opened.prompt} onClose={close} />;
}
