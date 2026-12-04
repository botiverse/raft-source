import { CHAT_OBJECT_WINDOW_FLAG_KEY, readServerFeatureFlag, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { canOpenObjectWindows } from "./objectWindowStore";

/** Whether Chat (Channel/DM and Thread) object windows are enabled for the active server in Raft Desktop. */
export function useChatObjectWindowEnabled(): boolean {
  const flag = useServerFeatureFlag(CHAT_OBJECT_WINDOW_FLAG_KEY);
  return flag.enabled && canOpenObjectWindows();
}

/** Non-reactive check for event handlers reading a specific server id's flag state. */
export function canUseChatObjectWindow(serverId: string | null): boolean {
  return readServerFeatureFlag(serverId, CHAT_OBJECT_WINDOW_FLAG_KEY) && canOpenObjectWindows();
}
