import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import { DesktopBrowserSignInSheet } from "../../src/features/desktopBrowserSignIn/DesktopBrowserSignInSheet";
import { desktopBrowserSignInRequest } from "../../src/features/desktopBrowserSignIn/desktopBrowserSignInRequest";
import { LoginSetupHostContext } from "../../src/features/login-with-raft/loginSetupHost";
import HumanLoginSetupPage from "../../src/pages/HumanLoginSetupPage";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAuthStore } from "../../src/store/authStore";
import { useServerStore } from "../../src/store/serverStore";
import type { Server } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// #wg-apps-ux:#22 review harness: the Login with Raft consent, drawn with the real components and example data.
// ?mode=light|dark&surface=sheet|page&scopes=one|several|identity&servers=1|3&rail=0|1&ret=https|http&lang=zh-CN
// sheet: Raft Desktop's sheet for an App opened from the rail (rail=1) or a page beside a conversation (rail=0).
// page: the web authorize page (/login-with-raft/setup) with the same request.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const surface = params.get("surface") === "page" ? "page" : "sheet";
const count = Math.max(1, Number(params.get("servers")) || 1);
const rail = params.get("rail") !== "0";
const scopeSet = params.get("scopes") ?? "identity";
// ret=http: a local development return address, which the consent shows with its `http://`.
const RETURN_URL = params.get("ret") === "http" ? "http://localhost:5173/auth/callback" : "https://raft-notes.botiverse-play.workers.dev/auth/callback";
const scope = scopeSet === "one" ? "openid" : scopeSet === "several" ? "openid profile agent:read app:read" : "openid profile";
const setupSearch = `?flow=oidc&client_id=raft-notes&return_to=${encodeURIComponent(RETURN_URL)}&scope=${encodeURIComponent(scope)}&state=s`;

const SERVER_NAMES: Array<[string, string]> = [["Raft", "raft"], ["Botiverse 设计组", "botiverse-design"], ["周末项目", "weekend"]];
const servers = Array.from({ length: count }, (_, index): Server => ({
  id: `server-${index + 1}`,
  name: SERVER_NAMES[index]?.[0] ?? `Server ${index + 1}`,
  avatarUrl: null,
  slug: SERVER_NAMES[index]?.[1] ?? `server-${index + 1}`,
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "pro",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-06-25T00:00:00.000Z",
}));
useAuthStore.setState({
  user: { id: "user-1", email: "you@example.com", name: "You", displayName: "You", avatarUrl: null, emailVerified: true },
  accessToken: "fixture",
  refreshToken: "fixture",
  loading: false,
  initialized: true,
} as never);
useServerStore.setState({ servers, current: servers[0], members: [], loading: false } as never);
const CLIENT = {
    id: "app-1",
    clientId: "raft-notes",
    appType: "third_party_global",
    name: "Raft Notes",
    description: "Raft Notes is a lightweight notebook for your team and its agents. Write notes in Markdown, pin them to channels, and let agents read and summarise them. Notes sync across every device you sign in on, and you can export them at any time.",
    whenToUse: "团队和 Agent 共用的笔记本。",
    homepageUrl: "https://raft-notes.botiverse-play.workers.dev/",
    returnUrl: RETURN_URL,
    logoUrl: "/visual-testing/login-consent/app-logo.svg",
    availability: "ready",
};
// GET /oauth/clients/lookup, the batch form (server_ids) or the single one.
api.get = (async (_url: string, config?: { params?: { server_ids?: string } }) => {
  const ids = config?.params?.server_ids?.split(",");
  return { data: ids ? { results: ids.map((serverId) => ({ serverId, status: 200, body: CLIENT })) } : CLIENT };
}) as unknown as typeof api.get;
api.post = (async () => ({ data: { evaluations: [] } })) as unknown as typeof api.post;

const ignore = () => {};
const request = desktopBrowserSignInRequest({ requestId: "fixture", setupSearch })!;
const pageHost = { search: setupSearch, deliver: ignore, embedded: false };

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      {surface === "page" ? (
        <div className="h-screen" data-testid="consent-review-page">
          <LoginSetupHostContext.Provider value={pageHost}>
            <HumanLoginSetupPage />
          </LoginSetupHostContext.Provider>
        </div>
      ) : (
        <>
          <div className="h-screen bg-layer-sidebar" />
          <DesktopBrowserSignInSheet request={request} preferredServerId="server-1" railApp={rail ? "Raft Notes" : null} onResult={ignore} onClose={ignore} />
        </>
      )}
    </VisualTestingRoot>
  </StrictMode>,
);
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
