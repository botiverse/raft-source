/**
 * The older MCP writes (an Agent's assignment or grant, a pin, the "default account", a vouch, a Connection's agents)
 * are retired while the account model is on: the server answers them 409 `managed_mcp_legacy_write_retired` (Warden,
 * #wg-apps-ux:#61). The web hides every control that makes one; a path that still sends one (a chat card from before,
 * a stale tab) gets this notice instead of an error: 「这个设置已经移到 App 详情 › 账号」, with a way there.
 *
 * Installed once on the API client (App, `installMcpLegacyWriteRetiredNotice`); `mcpAppErrorMessage` says nothing for
 * the refusal, so a caller's own error line stays empty.
 */
import type { AxiosError, AxiosInstance } from "axios";
import api from "../../../../api/client";
import { shownLocaleMessages } from "../../../../i18n/messages";
import { useServerStore } from "../../../../store/serverStore";
import { refusalCodeOf } from "../../../../utils/apiErrorResponse";
import { showToast } from "../../../toastBridge";
import { mcpAppDetailSearch } from "../../../../features/apps/useAppDetailAddress";

export const MCP_LEGACY_WRITE_RETIRED_CODE = "managed_mcp_legacy_write_retired";

/** Whether a failed request is a retired older write. */
export function isMcpLegacyWriteRetired(error: unknown): boolean {
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  return response?.status === 409 && refusalCodeOf(response.data) === MCP_LEGACY_WRITE_RETIRED_CODE;
}

const APP_IN_PATH = [/\/mcp\/apps\/([^/?#]+)/, /\/mcp\/servers\/([^/?#]+)/, /\/mcp\/agents\/[^/?#]+\/assignments\/([^/?#]+)/];

/** The App an older write was about, from its path; null when the path doesn't name one (a Connection's). */
export function mcpLegacyWriteAppId(url: string | undefined): string | null {
  if (!url) return null;
  for (const pattern of APP_IN_PATH) {
    const match = pattern.exec(url);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return null;
}

/** The App's 账号 on the Apps page (the Apps page itself without an App), on the current server. */
export function mcpModelAccountsPath(appId: string | null): string {
  const slug = useServerStore.getState().current?.slug ?? null;
  const base = slug ? `/s/${encodeURIComponent(slug)}/apps` : "/apps";
  return appId ? `${base}${mcpAppDetailSearch(appId)}` : base;
}

/** Goes to a path in this tab, through the router (it follows the history as Back does). */
function goTo(path: string): void {
  window.history.pushState(window.history.state, "", path);
  window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
}

/** Shows the notice for a retired older write; true when `error` was one. */
export function noteMcpLegacyWriteRetired(error: unknown): boolean {
  if (!isMcpLegacyWriteRetired(error)) return false;
  const { messages } = shownLocaleMessages();
  const path = mcpModelAccountsPath(mcpLegacyWriteAppId((error as AxiosError).config?.url));
  showToast({
    title: messages["mcpModel.legacyRetired"],
    type: "info",
    actionProps: { children: messages["mcpModel.legacyRetiredOpen"], onClick: () => goTo(path) },
  });
  return true;
}

/**
 * Puts the notice on every answer of `client`; returns the uninstall. The App shell installs it while someone is
 * signed in, so an older MCP write the account model retired (409) says where it moved, from wherever it was sent.
 */
export function installMcpLegacyWriteRetiredNotice(client: AxiosInstance = api): () => void {
  const id = client.interceptors.response.use(undefined, (error: unknown) => {
    noteMcpLegacyWriteRetired(error);
    return Promise.reject(error);
  });
  return () => client.interceptors.response.eject(id);
}
