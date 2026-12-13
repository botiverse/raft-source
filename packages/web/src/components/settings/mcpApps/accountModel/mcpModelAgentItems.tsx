import { helperText } from "@botiverse/raft-ui";
import type { ChoiceListItem } from "@botiverse/raft-ui/wip";
import AvatarSlot from "../../../ui/AvatarSlot";
import type { McpModelAgentLookup } from "./mcpAccountModelView";

/**
 * The Agents as ChoiceList rows (name, face; search by name), in the server's order. An App's own bot is left out
 * unless it is already ticked, so it can still be unticked. `note` gives a row its one helper line (who turned the
 * App off for it, 「创建者关闭」).
 */
export function mcpModelAgentItems(
  agentIds: readonly string[],
  lookup: McpModelAgentLookup,
  ticked: ReadonlySet<string>,
  note?: (agentId: string) => string | null,
): ChoiceListItem[] {
  const items: ChoiceListItem[] = [];
  for (const agentId of agentIds) {
    const agent = lookup(agentId);
    if (agent.appBot && !ticked.has(agentId)) continue;
    const line = note?.(agentId) ?? null;
    items.push({
      value: agentId,
      label: agent.name,
      searchText: agent.name,
      media: <AvatarSlot context="compact-list" type="agent" agentAvatarUrl={agent.avatarUrl} />,
      ...(line ? { description: helperText(line, { why: "consequence", about: "mcp exclusions" }) } : {}),
    });
  }
  return items;
}
