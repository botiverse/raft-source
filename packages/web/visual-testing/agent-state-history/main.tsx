import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import type { AgentStateReadLogEntry } from "@botiverse/raft-shared";
import api from "../../src/api/client";
import { AgentStateReadsSection } from "../../src/features/settings/administration/AgentStateReadsSection";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useServerStore } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// Agent state reads (#wg-rbac:#144): Settings › Administration's read-only
// read log, as an owner, on fake data, no server, for local screenshots.
//   ?mode=light|dark&lang=en|zh-CN
//   &empty=1 (no reads)
// <html data-case-ready> is set once the log has loaded.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const empty = params.get("empty") === "1";
const SERVER = "visual-server";
const VIEWER = "visual-owner";

const agent = (id: string, displayName: string, creatorId: string, extra: Partial<Agent> = {}) => ({
  id, name: id, displayName, avatarUrl: `pixel:random:${id}`, serverId: SERVER, creatorType: "user", creatorId,
  deletedAt: null, status: "active", ...extra,
});
const AGENTS = [
  agent("kirby", "Kirby", "visual-lee"),
  agent("warden", "Warden", "visual-mia"),
  agent("scout", "Scout", "visual-mia"),
  agent("atlas", "Atlas", "visual-omar"),
  agent("nova", "Nova", "visual-lee"),
  agent("tenny", "Tenny", "visual-omar"),
];
const ref = (id: string) => ({ id, name: id });
const read = (id: string, reader: string, target: string, readAt: string, hours: number, eventCount: number): AgentStateReadLogEntry => ({
  id, reader: ref(reader), target: ref(target), readAt, eventCount,
  to: readAt, from: new Date(Date.parse(readAt) - hours * 3_600_000).toISOString(),
});
const READS: AgentStateReadLogEntry[] = empty ? [] : [
  read("r1", "warden", "kirby", "2026-12-03T08:30:00.000Z", 24, 42),
  read("r2", "atlas", "nova", "2026-12-03T07:55:00.000Z", 6, 9),
  read("r3", "warden", "kirby", "2026-12-02T18:10:00.000Z", 2, 5),
  read("r4", "scout", "kirby", "2026-12-02T10:00:00.000Z", 12, 17),
  read("r5", "warden", "kirby", "2026-12-01T21:45:00.000Z", 1, 1),
];

type Config = { params?: Record<string, string | number> };
const base = `/servers/${SERVER}/agent-state-history`;
api.get = (async (url: string, config?: Config) => {
  if (url === `${base}/reads`) {
    const limit = Number(config?.params?.limit ?? 20);
    // Three to a page here, so the next page's button shows.
    const pageSize = Math.min(limit, 3);
    const start = config?.params?.beforeId ? READS.findIndex((r) => r.id === config.params!.beforeId) + 1 : 0;
    const page = READS.slice(start, start + pageSize);
    const last = page[page.length - 1];
    return { data: { reads: page, nextBefore: start + pageSize < READS.length && last ? { readAt: last.readAt, id: last.id } : null } };
  }
  return { data: {} };
}) as unknown as typeof api.get;
useServerStore.setState({ current: { id: SERVER, slug: "acme", name: "Acme Studio", role: "owner" } } as never);
useAuthStore.setState({ user: { id: VIEWER, name: VIEWER, displayName: VIEWER } } as never);
useAgentStore.setState({ agents: AGENTS } as never);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="min-h-screen bg-layer-canvas text-foreground">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <AgentStateReadsSection />
        </div>
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

function settle() {
  if (!document.querySelector('[data-testid="state-history-reads"]')) return void requestAnimationFrame(settle);
  void document.fonts.ready.then(() => setTimeout(() => document.documentElement.setAttribute("data-case-ready", ""), 600));
}
const start = () => {
  render();
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
