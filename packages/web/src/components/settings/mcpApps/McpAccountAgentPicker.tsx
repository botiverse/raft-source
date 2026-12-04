import { Badge, Checkbox, InputGroup, InputGroupAddon, InputGroupInput, Switch } from "@botiverse/raft-ui";
import { Search } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { ChannelMemberListShell, ChannelMemberRow, ChannelMemberSectionHeader } from "../../channel/ChannelMemberList";
import { MCP_PICKER_SEARCH_FROM, mcpPickerFilter, mcpPickerRow, mcpPickerRowLocked, mcpPickerSummary } from "./mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerRow, McpPickerSummary, McpPickerValue } from "./mcpAccountAgentRows";

function AgentCheckbox({ agentId, label, checked, mixed, disabled, onToggle }: {
  agentId: string;
  label: string;
  checked: boolean;
  mixed: boolean;
  disabled: boolean;
  onToggle: (agentId: string, checked: boolean) => void;
}) {
  const handleChange = useCallback((next: boolean) => onToggle(agentId, next), [agentId, onToggle]);
  return (
    <Checkbox
      checked={checked}
      indeterminate={mixed}
      disabled={disabled}
      onCheckedChange={handleChange}
      aria-label={label}
      data-testid={`mcp-account-picker-check-${agentId}`}
    />
  );
}

/**
 * Which Agents use one MCP App account (RFC 087 §7.2; design p:comp-picker, edit-notion,
 * m-edit-notion, settings-add): the channel member list's rows (R19) with a checkbox each, search
 * from nine Agents, and for a new team account the "All agents" switch (Q7: on hides the list; be the
 * default). Edit has none (`allAgentsSwitch={false}`): the default is the row menu's (#proj-apps:#121).
 *
 * Each row says on its second line what choosing it does, as text (R34): the account it uses now
 * ("Uses Bob's account", "Uses ops@acme.com"), that a personal account takes priority over a shared
 * one, that the App is off for it, and "In external channels" (D8, Q19). Not chosen and using
 * another account under a shared edit, the box is half-checked (p:comp-picker semi, Q25): ticking one
 * pinned to another shared account moves it; one whose personal account takes priority is read-only
 * (it can only be unpinned when it is already chosen here). No writes: the dialog saves `onChange`'s value and shows its summary.
 */
export function McpAccountAgentPicker({
  account,
  agents,
  value,
  onChange,
  disabled = false,
  allAgentsSwitch = true,
  "aria-labelledby": labelledBy,
}: {
  account: McpPickerAccount;
  agents: readonly McpPickerAgent[];
  value: McpPickerValue;
  onChange: (value: McpPickerValue, summary: McpPickerSummary) => void;
  disabled?: boolean;
  /** A team account's "All agents" (be the default). Off in Edit: the default is the row menu's. */
  allAgentsSwitch?: boolean;
  "aria-labelledby"?: string;
}) {
  const { formatMessage } = useIntl();
  const [query, setQuery] = useState("");
  const switchId = useId();
  const shared = account.kind === "shared";
  const showList = !(shared && allAgentsSwitch && value.allAgents);
  const chosen = useMemo(() => new Set(value.agentIds), [value.agentIds]);
  const visible = useMemo(() => mcpPickerFilter(agents, query), [agents, query]);

  const emit = useCallback((next: McpPickerValue) => onChange(next, mcpPickerSummary(account, agents, next)), [account, agents, onChange]);
  const handleAllAgents = useCallback((checked: boolean) => emit({ allAgents: checked, agentIds: [] }), [emit]);
  const toggle = useCallback((agentId: string, checked: boolean) => {
    const agentIds = checked ? [...value.agentIds.filter((id) => id !== agentId), agentId] : value.agentIds.filter((id) => id !== agentId);
    emit({ allAgents: false, agentIds });
  }, [emit, value.agentIds]);
  const handleQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value), []);

  const noteLines = (row: McpPickerRow, locked: boolean): string[] => {
    const lines: string[] = [];
    const { elsewhere } = row;
    const owner = elsewhere?.kind === "personal" ? elsewhere.ownerName ?? formatMessage({ id: "settings.mcpApp.accountPicker.anotherMember" }) : "";
    if (row.personalSignedOut && elsewhere?.kind === "personal") {
      // Its shared pin, if any, is not used meanwhile (RFC 087 §5), so it is not named here.
      lines.push(elsewhere.isViewer
        ? formatMessage({ id: "settings.mcpApp.accountPicker.yourAccountSignedOut" })
        : formatMessage({ id: "settings.mcpApp.accountPicker.ownerAccountSignedOut" }, { owner }));
    } else if (!row.personalTakesPriority && elsewhere?.kind === "personal" && !elsewhere.usable && !elsewhere.isViewer) {
      lines.push(formatMessage({ id: "settings.mcpApp.accountPicker.ownerAccountBroken" }, { owner }));
    } else if (row.personalTakesPriority && elsewhere?.kind === "personal") {
      lines.push(elsewhere.isViewer
        ? formatMessage({ id: "settings.mcpApp.accountPicker.yourAccountTakesPriority" })
        : formatMessage({ id: "settings.mcpApp.accountPicker.ownerAccountTakesPriority" }, { owner: elsewhere.ownerName ?? formatMessage({ id: "settings.mcpApp.accountPicker.anotherMember" }) }));
    } else if (elsewhere?.kind === "personal") {
      lines.push(elsewhere.isViewer
        ? formatMessage({ id: "settings.mcpApp.accountPicker.usesYourOtherAccount" })
        : formatMessage({ id: "settings.mcpApp.accountPicker.usesOwnerAccount" }, { owner: elsewhere.ownerName ?? formatMessage({ id: "settings.mcpApp.accountPicker.anotherMember" }) }));
    } else if (elsewhere?.kind === "shared") {
      lines.push(formatMessage({ id: "settings.mcpApp.accountPicker.usesShared" }, { account: elsewhere.name ?? formatMessage({ id: "settings.mcpApp.accountPicker.anotherSharedAccount" }) }));
    }
    // A locked row says its state only: saving doesn't touch it.
    if (row.agent.appExplicitlyOff) {
      lines.push(formatMessage({ id: shared && !locked ? "settings.mcpApp.accountPicker.appOffTurnsOn" : "settings.mcpApp.accountPicker.appOff" }));
    }
    else if (row.needsApp && !locked) lines.push(formatMessage({ id: "settings.mcpApp.accountPicker.noAppYet" }));
    return lines;
  };

  const renderRow = (agent: McpPickerAgent) => {
    const row = mcpPickerRow(account, agent);
    const isChosen = chosen.has(agent.agentId);
    const locked = mcpPickerRowLocked(row, isChosen);
    const lines = noteLines(row, locked);
    const secondary = (
      <>
        {agent.description ? <span className="block truncate">{agent.description}</span> : null}
        {lines.map((line) => (
          <span key={line} className="block whitespace-normal text-foreground-muted" data-testid="mcp-account-picker-note">{line}</span>
        ))}
      </>
    );
    return (
      <li key={agent.agentId} data-testid={`mcp-account-picker-row-${agent.agentId}`}>
        <ChannelMemberRow
          type="agent"
          agentId={agent.agentId}
          agentAvatarUrl={agent.avatarUrl}
          name={(
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate">{agent.name}</span>
              {agent.inExternalChannels ? (
                <Badge variant="information" className="shrink-0" data-testid="mcp-account-picker-external">
                  {formatMessage({ id: "settings.mcpApp.accountPicker.inExternalChannels" })}
                </Badge>
              ) : null}
            </span>
          )}
          secondary={agent.description || lines.length > 0 ? secondary : null}
          trailing={(
            <AgentCheckbox
              agentId={agent.agentId}
              label={agent.name}
              checked={isChosen}
              mixed={!isChosen && row.mixed}
              disabled={disabled || locked}
              onToggle={toggle}
            />
          )}
        />
      </li>
    );
  };

  return (
    <div className="stack-y-3" data-testid="mcp-account-picker">
      {shared && allAgentsSwitch ? (
        <label htmlFor={switchId} className="flex items-start justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-subhead font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.accountPicker.allAgents" })}</span>
            <span className="mt-0.5 block text-caption text-foreground-muted">{formatMessage({ id: "settings.mcpApp.accountPicker.allAgentsHint" })}</span>
          </span>
          <Switch
            id={switchId}
            checked={value.allAgents}
            disabled={disabled}
            onCheckedChange={handleAllAgents}
            data-testid="mcp-account-picker-all-agents"
          />
        </label>
      ) : null}
      {showList ? (
        <>
          {agents.length >= MCP_PICKER_SEARCH_FROM ? (
            <InputGroup size="md">
              <InputGroupAddon>
                <Search aria-hidden size={14} />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={query}
                onChange={handleQuery}
                placeholder={formatMessage({ id: "settings.mcpApp.accountPicker.search" })}
                aria-label={formatMessage({ id: "settings.mcpApp.accountPicker.search" })}
                autoComplete="off"
                data-testid="mcp-account-picker-search"
              />
            </InputGroup>
          ) : null}
          <ChannelMemberListShell framed data-testid="mcp-account-picker-list">
            <section role="group" aria-labelledby={labelledBy}>
              <ChannelMemberSectionHeader>{formatMessage({ id: "agent.channelMembers.agents" })}</ChannelMemberSectionHeader>
              {visible.length > 0 ? (
                <ul>{visible.map(renderRow)}</ul>
              ) : (
                <div className="px-4 py-3 text-caption text-foreground-muted" data-testid="mcp-account-picker-no-match">
                  {formatMessage({ id: "settings.mcpApp.accountPicker.noMatch" })}
                </div>
              )}
            </section>
          </ChannelMemberListShell>
        </>
      ) : null}
    </div>
  );
}
