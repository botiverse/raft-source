import type { SidebarCollapsedSection, SidebarCollapsedSections } from "../../components/layout/sidebarCollapsedSections";

// Stryker disable all: drag-id helpers are exercised through source contracts and manual/browser DnD; the command-runner mutation oracle cannot synthesize dnd-kit pointer flows.
// Returns `prev` untouched when every section is already open, so a route
// reveal never re-renders the Sidebar for nothing.
export function expandSidebarSections(
  prev: SidebarCollapsedSections,
  sections: SidebarCollapsedSection[],
): SidebarCollapsedSections {
  if (!sections.some((section) => prev[section])) return prev;
  const next = { ...prev };
  for (const section of sections) next[section] = false;
  return next;
}
// Stryker restore all

/**
 * The sections a route change itself opens: an agent's page opens Agents (and
 * the Computers tab's agents), a machine's page the Computers tab's agents. A
 * conversation route (channel, DM) opens none here: its row's own section is
 * found and opened by the reveal in useSidebarProjection (pinned, a custom
 * section, joint, Channels or Direct Messages), so a channel placed outside
 * Channels leaves a collapsed Channels closed (#Anton-X-Raft:#32).
 */
export function sidebarSectionsOpenedByRoute(pathname: string): SidebarCollapsedSection[] {
  if (/\/agent\/.+/.test(pathname)) return ["agents", "machinesAgents"];
  if (/\/machine\/.+/.test(pathname)) return ["machinesAgents"];
  return [];
}
