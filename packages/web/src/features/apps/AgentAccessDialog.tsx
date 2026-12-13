import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogSheetContent,
  DialogTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  ListRowGroup,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { Search } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import { MCP_PICKER_SEARCH_FROM } from "../../components/settings/mcpApps/mcpAccountAgentRows";
import Banner from "../../components/ui/Banner";
import SectionHeader from "../../components/ui/SectionHeader";
import { AgentAccessAgentRow } from "./AgentAccessAgentRow";
import { filterAgentAccessRows } from "./agentAccessRows";
import type { AgentAccessList, AgentAccessRow } from "./agentAccessRows";

type RowHandlers = {
  busyAgents: ReadonlySet<string>;
  onSwitch: (row: AgentAccessRow, enabled: boolean) => void;
  onApprove: (row: AgentAccessRow) => void;
  onDeny: (row: AgentAccessRow) => void;
};

/**
 * The list of an installed App's "Who can use it" (#wg-apps-ux:#20), behind the card's Edit (App
 * detail v6, owners and admins): first the range or the server vouch (`head`), then how many are
 * on, the search from nine agents (the MCP account picker's threshold), one row per agent
 * (`AgentAccessAgentRow`, the requests first), and, for a viewer who isn't an admin
 * (`manageIntegrations` without `manageExternalAuth`), how many others an admin decides. It is the
 * only place the list scrolls, so the detail's length never depends on how many agents there are.
 * Each switch acts at once (Undo toast, which stays reachable over the dialog, busy, the switch
 * shown flipped until its refresh), so there is nothing to commit: no footer, × closes it (as
 * Settings' link previews). A switch's error shows here while it is open. DS Dialog `md`, a sheet
 * on a phone (a long, searchable list). Closing it gives focus to `finalFocus`, the card's Edit,
 * whatever opened it ("N more waiting", whose row may be gone by then, or an App just added).
 */
export function AgentAccessDialog({
  open,
  onOpenChange,
  appName,
  list,
  isAdmin,
  error,
  finalFocus,
  head,
  ...handlers
}: RowHandlers & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus: RefObject<HTMLButtonElement | null>;
  appName: string;
  list: AgentAccessList;
  isAdmin: boolean;
  error: string;
  /**
   * Over the list, what decides who can use it at all (App detail v6, cindyz 2026-11-30): an installed App's range
   * (All agents / Selected agents) or an App built here's server vouch, for an owner or admin.
   */
  head?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const searchRef = useRef<HTMLInputElement>(null);
  // With a search field, finding an agent is what people came for; on touch the dialog itself
  // takes focus, so the keyboard doesn't open by itself (as Settings' link previews).
  const initialFocus = useCallback(
    (openType: string): HTMLElement | true => (openType !== "touch" && searchRef.current) || true,
    [],
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogSheetContent initialFocus={initialFocus} finalFocus={finalFocus} data-testid="agent-access-dialog">
        <DialogHeader>
          <DialogTitle>{formatMessage({ id: "apps.detail.access.dialog.title" }, { app: appName })}</DialogTitle>
          <DialogClose aria-label={formatMessage({ id: "common.close" })} />
        </DialogHeader>
        <DialogBody className="grid gap-3">
          {error ? <Banner intent="warning" density="sm">{error}</Banner> : null}
          {head ? <ListRowGroup className="@container" data-testid="agent-access-dialog-head">{head}</ListRowGroup> : null}
          <AgentAccessDialogList list={list} isAdmin={isAdmin} searchRef={searchRef} {...handlers} />
        </DialogBody>
      </DialogSheetContent>
    </Dialog>
  );
}

/** The dialog's content, mounted only while it is open: the search starts empty each time. */
function AgentAccessDialogList({
  list,
  isAdmin,
  searchRef,
  busyAgents,
  onSwitch,
  onApprove,
  onDeny,
}: RowHandlers & { list: AgentAccessList; isAdmin: boolean; searchRef: RefObject<HTMLInputElement | null> }) {
  const { formatMessage } = useIntl();
  const [query, setQuery] = useState("");
  const handleQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value), []);
  const visibleRows = useMemo(() => filterAgentAccessRows(list.rows, query), [list.rows, query]);
  const searchLabel = formatMessage({ id: "apps.detail.access.search" });
  // No agent to show (the range alone, over it): no list, no count, no "no match".
  if (list.rows.length === 0) return null;
  return (
    <>
      <SectionHeader
        label={formatMessage({ id: isAdmin ? "apps.detail.access.agents" : "apps.detail.access.yourAgents" })}
        action={isAdmin ? (
          <Text.Mono size="meta" variant="note" data-testid="agent-access-count">
            {formatMessage({ id: "apps.detail.access.onCount" }, { on: list.onCount, total: list.rows.length })}
          </Text.Mono>
        ) : null}
      />
      {list.rows.length >= MCP_PICKER_SEARCH_FROM ? (
        <InputGroup size="md">
          <InputGroupAddon>
            <Search aria-hidden size={14} />
          </InputGroupAddon>
          <InputGroupInput
            ref={searchRef}
            type="search"
            value={query}
            onChange={handleQuery}
            placeholder={searchLabel}
            aria-label={searchLabel}
            autoComplete="off"
            data-testid="agent-access-search"
          />
        </InputGroup>
      ) : null}
      {visibleRows.length > 0 ? (
        <ListRowGroup data-testid="agent-access-list">
          {visibleRows.map((row) => (
            <AgentAccessAgentRow
              key={row.agentId}
              row={row}
              busy={busyAgents.has(row.agentId)}
              onSwitch={onSwitch}
              onApprove={onApprove}
              onDeny={onDeny}
            />
          ))}
        </ListRowGroup>
      ) : (
        <Text.Sans size="small" variant="muted" data-testid="agent-access-no-match">
          {helperText(formatMessage({ id: "apps.detail.access.noMatch" }), { why: "recovery", about: "app agent access" })}
        </Text.Sans>
      )}
      {!isAdmin && list.othersCount > 0 ? (
        <Text.Sans size="small" variant="muted" data-testid="agent-access-others">
          {helperText(formatMessage({ id: "apps.detail.access.othersDecided" }, { count: list.othersCount }), { why: "audience", about: "app agent access" })}
        </Text.Sans>
      ) : null}
    </>
  );
}
