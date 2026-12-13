import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import { Bot } from "lucide-react";
import AvatarSlot from "../../components/ui/AvatarSlot";
import { ListToolbarTagFilter } from "../../components/ui/ListToolbarTagFilter";
import { agentRuntimeFacts } from "./memberEntryFacts";
import { useRuntimeDeprecatedHere } from "../../hooks/useServerRuntimeCatalog";
import { knownUsageFilterPicks } from "./membersAgentUsageFilterModel";
import type { UsageFilterOption, UsageFilterOptions } from "./membersAgentUsageFilterModel";

// The agent filter of Members › Agents › Usage (#proj-o11y:#36, v5 mock): a
// filter of several values, a TagFilter (Raft DS › TagFilter), a tag per pick
// with its ×. Runtime and Model are quick picks (each selects its agents),
// each under its heading, then every agent with its avatar; a search, as the
// agents can be many. The items never change while it is open: they are the
// latest answer's agents (useMembersAgentUsage).

export function MembersAgentUsageFilter({ options, value, onChange }: {
  options: UsageFilterOptions;
  /** The picks, as option ids. */
  value: readonly string[];
  onChange: (picks: string[]) => void;
}) {
  const { formatMessage, locale } = useIntl();
  const name = formatMessage({ id: "layout.sidebar.agents" });
  const deprecatedHere = useRuntimeDeprecatedHere();

  const { groups, byId, labels } = useMemo(() => {
    const labelOf = (option: UsageFilterOption): string => {
      if (option.kind === "agent") return option.agent.displayName || option.agent.name;
      const facts = agentRuntimeFacts(option.agent, formatMessage, deprecatedHere);
      return (option.kind === "runtime" ? facts.runtime : facts.model) ?? option.id;
    };
    const all = [...options.runtime, ...options.model, ...options.agent];
    const labelById = new Map(all.map((option) => [option.id, labelOf(option)]));
    const ids = (list: readonly UsageFilterOption[]) => list.map((option) => option.id);
    const agents = ids(options.agent).sort((a, b) => labelById.get(a)!.localeCompare(labelById.get(b)!, locale, { sensitivity: "base" }));
    const list = [
      { label: formatMessage({ id: "members.page.column.runtime" }), items: ids(options.runtime) },
      { label: formatMessage({ id: "members.page.column.model" }), items: ids(options.model) },
      { label: name, items: agents },
    ].filter((group) => group.items.length > 0);
    return { groups: list, byId: new Map(all.map((option) => [option.id, option])), labels: labelById };
  }, [deprecatedHere, formatMessage, locale, name, options]);

  // The picks still offered (an agent may have gone since it was picked), in pick order.
  const picked = useMemo(() => knownUsageFilterPicks(value, options).map((option) => option.id), [options, value]);
  const labelOf = useCallback((id: string) => labels.get(id) ?? id, [labels]);
  const renderItem = useCallback((id: string) => {
    const choice = byId.get(id);
    return (
      <span className="flex min-w-0 items-center gap-2" data-testid={`members-usage-filter-option-${id}`}>
        {choice?.kind === "agent" ? <AvatarSlot context="menu-item" type="agent" agentAvatarUrl={choice.agent.avatarUrl} /> : null}
        <span className="truncate">{labelOf(id)}</span>
        {choice && choice.kind !== "agent" ? (
          <span className="shrink-0 font-mono text-mono-meta text-foreground-hint">{choice.agentIds.length}</span>
        ) : null}
      </span>
    );
  }, [byId, labelOf]);

  return (
    <ListToolbarTagFilter<string>
      name={name}
      icon={<Bot />}
      groups={groups}
      value={picked}
      onValueChange={onChange}
      labelOf={labelOf}
      renderItem={renderItem}
      searchable={formatMessage({ id: "members.usage.filter.search" })}
      popupClassName="w-65"
      testId="members-usage-filter"
    />
  );
}
