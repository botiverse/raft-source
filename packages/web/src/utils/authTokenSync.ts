import type { RefreshTokens } from "./refreshCoordinator";

export type TokenSyncSource = "local" | "external";

type TokenListener = (tokens: RefreshTokens, meta: { source: TokenSyncSource }) => void;
type ClearedListener = () => void;
type StorageListener = (listener: (event: StorageEvent) => void) => void;

const CHANNEL_NAME = "slock-auth-tokens";

export function createAuthTokenSync(params: {
  channel?: BroadcastChannel;
  addStorageListener?: StorageListener;
  removeStorageListener?: StorageListener;
  readAccessToken: () => string | null;
  readRefreshToken: () => string | null;
}) {
  const sourceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const listeners = new Set<TokenListener>();
  const clearedListeners = new Set<ClearedListener>();
  const channel = params.channel
    ?? (typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null);
  (channel as unknown as { unref?: () => void } | null)?.unref?.();

  function emit(tokens: RefreshTokens, source: TokenSyncSource) {
    for (const listener of listeners) listener(tokens, { source });
  }

  function emitCleared() {
    for (const listener of clearedListeners) listener();
  }

  function parseMessage(data: unknown): { kind: "updated"; tokens: RefreshTokens } | { kind: "cleared" } | null {
    if (!data || typeof data !== "object") return null;
    const event = data as { type?: unknown; sourceId?: unknown; accessToken?: unknown; refreshToken?: unknown };
    if (event.sourceId === sourceId) return null;
    if (event.type === "tokens-cleared") return { kind: "cleared" };
    if (event.type !== "tokens-updated") return null;
    if (typeof event.accessToken !== "string" || typeof event.refreshToken !== "string") return null;
    return { kind: "updated", tokens: { accessToken: event.accessToken, refreshToken: event.refreshToken } };
  }

  const handleChannelMessage = (event: MessageEvent) => {
    const parsed = parseMessage(event.data);
    if (!parsed) return;
    if (parsed.kind === "cleared") emitCleared();
    else emit(parsed.tokens, "external");
  };
  channel?.addEventListener("message", handleChannelMessage);

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== "slock_refresh_token" && event.key !== "slock_access_token" && event.key !== null) return;
    const accessToken = params.readAccessToken();
    const refreshToken = params.readRefreshToken();
    if (accessToken && refreshToken) emit({ accessToken, refreshToken }, "external");
    else if (!accessToken && !refreshToken) emitCleared();
  };

  const addStorageListener: StorageListener | null = params.addStorageListener
    ?? (typeof window !== "undefined"
      ? (listener) => window.addEventListener("storage", listener as EventListener)
      : null);
  const removeStorageListener: StorageListener | null = params.removeStorageListener
    ?? (typeof window !== "undefined"
      ? (listener) => window.removeEventListener("storage", listener as EventListener)
      : null);
  addStorageListener?.(handleStorage);

  return {
    subscribe(listener: TokenListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    subscribeCleared(listener: ClearedListener) {
      clearedListeners.add(listener);
      return () => clearedListeners.delete(listener);
    },

    publish(tokens: RefreshTokens) {
      emit(tokens, "local");
      channel?.postMessage({
        type: "tokens-updated",
        sourceId,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });
    },

    publishCleared() {
      channel?.postMessage({
        type: "tokens-cleared",
        sourceId,
      });
    },

    close() {
      channel?.removeEventListener("message", handleChannelMessage);
      removeStorageListener?.(handleStorage);
      channel?.close();
      listeners.clear();
      clearedListeners.clear();
    },
  };
}

export const authTokenSync = createAuthTokenSync({
  readAccessToken: () => localStorage.getItem("slock_access_token"),
  readRefreshToken: () => localStorage.getItem("slock_refresh_token"),
});
