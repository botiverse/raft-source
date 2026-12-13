import { RefreshCw } from "lucide-react";
import { Badge, Button, Card, DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm, Input, Status, Text, helperText } from "@botiverse/raft-ui";
import { useCallback, useId, useMemo, useState } from "react";
import type { ChangeEvent, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import { TruncatedTooltip } from "../../message/TruncatedTooltip";
import Banner from "../../ui/Banner";
import Tooltip from "../../ui/Tooltip";
import FormField from "../../ui/FormField";
import { McpAuthKindLabel } from "./McpAuthKindLabel";
import { McpHeaderNameList } from "./McpHeaderNameList";
import { useRecheckFocusHandoff } from "./useRecheckFocusHandoff";
import { mcpAppHealthReason, mcpAppHealthWordId } from "./mcpAppApi";
import type { McpAppView } from "./mcpAppApi";
import type { McpModelTools } from "./accountModel/mcpAccountModelApi";
import { MCP_APP_REASON_COPY } from "../../../features/apps/mcpAppStatusReason";
import type { MessageId } from "../../../i18n/messages";
import { formatRelativeTime } from "../../../utils/relativeTime";

const CHECKED_AT_FORMAT = { dateStyle: "medium", timeStyle: "short" } as const;

/** A server clock a little ahead of this one's reads as just now, never "in 1 minute". */
function notInFuture(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) || ms <= currentTimeMs() ? iso : new Date(currentTimeMs()).toISOString();
}

function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DescriptionItem>
      <DescriptionTerm className="font-bold text-foreground-muted">{label}</DescriptionTerm>
      <DescriptionDetails className="text-foreground">{children}</DescriptionDetails>
    </DescriptionItem>
  );
}

/**
 * An existing App's server facts. The URL can be changed only for an App from a pasted URL, by an
 * App manager, and only while its details are being edited (`editing`): otherwise it is a fact
 * like the others. A Raft template's server and sign-in are maintained by Raft. The sign-in kind
 * never changes after create.
 */
export function McpAppServerFacts({
  view,
  endpointUrl,
  onEndpointUrlChange,
  headerNames,
  onHeaderNamesChange,
  canManage,
  editing = true,
  onRefresh,
  refreshing,
}: {
  view: McpAppView;
  endpointUrl: string;
  onEndpointUrlChange: (value: string) => void;
  /** An API-key App's required header names being edited (URL Apps only). */
  headerNames: string[];
  onHeaderNamesChange: (names: string[]) => void;
  canManage: boolean;
  /** The details' Edit is open: the URL and header names are fields. */
  editing?: boolean;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { formatMessage, formatDate, locale } = useIntl();
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => onEndpointUrlChange(event.target.value), [onEndpointUrlChange]);
  const locked = view.source.maintainedByRaft;
  const urlEditable = canManage && editing && !locked;
  const endpointChanged = endpointUrl.trim() !== view.server.endpointUrl;
  const { health } = view.server;
  // Check again goes away under focus when the server answers: focus moves
  // to the status line (which then reads the new status), not the page.
  const showsRecheck = canManage && health.status === "unreachable";
  const { statusRef: healthRef, noteRecheckFocused, noteRecheckBlurred } = useRecheckFocusHandoff<HTMLSpanElement>(showsRecheck);
  return (
    <div className="stack-y-3" data-testid="mcp-app-server-facts">
      {urlEditable ? (
        <FormField label={formatMessage({ id: "settings.mcpApp.server.urlLabel" })} size="compact">
          <Input
            type="url"
            value={endpointUrl}
            onChange={handleChange}
            className="w-full font-mono"
            data-testid="mcp-server-url-input"
          />
        </FormField>
      ) : null}
      {urlEditable && endpointChanged ? (
        <Banner intent="warning" density="sm" data-testid="mcp-server-url-change-warning">
          {formatMessage({ id: "settings.mcpApp.server.urlChangeWarning" })}
        </Banner>
      ) : null}
      {urlEditable && view.server.authKind === "headers" ? (
        <div className="stack-y-2" data-testid="mcp-app-header-names-edit">
          {view.server.requiredHeaderNames.length === 0 ? (
            <Banner intent="warning" density="sm">{formatMessage({ id: "settings.mcpApp.headers.unsetWarning" })}</Banner>
          ) : null}
          <McpHeaderNameList names={headerNames} onChange={onHeaderNamesChange} />
        </div>
      ) : null}
      <DescriptionList direction="horizontal" className="gap-x-4 gap-y-3">
        {urlEditable ? null : (
          <FactRow label={formatMessage({ id: "settings.mcpApp.server.urlLabel" })}>
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-mono break-all" data-testid="mcp-server-url-locked">{view.server.endpointUrl}</span>
              {locked ? <Badge variant="success">{formatMessage({ id: "settings.connectedApps.mcp.maintainedByRaft" })}</Badge> : null}
            </span>
          </FactRow>
        )}
        <FactRow label={formatMessage({ id: "settings.mcpApp.server.transport" })}>
          <span className="flex flex-wrap gap-x-2">
            <span>{formatMessage({ id: "settings.mcpApp.server.transportStreamableHttp" })}</span>
            {view.server.serverInfo?.protocolVersion ? <span className="font-mono text-mono-meta text-foreground-muted">{view.server.serverInfo.protocolVersion}</span> : null}
          </span>
        </FactRow>
        <FactRow label={formatMessage({ id: "settings.mcpApp.server.signIn" })}>
          <span className="flex flex-wrap items-center gap-2">
            <McpAuthKindLabel authKind={view.server.authKind} />
            {view.server.authKind === "headers" && view.server.requiredHeaderNames.length > 0 ? (
              <span className="font-mono text-mono-meta" data-testid="mcp-app-required-headers">{view.server.requiredHeaderNames.join(", ")}</span>
            ) : null}
          </span>
        </FactRow>
        <FactRow label={formatMessage({ id: "settings.mcpApp.server.health" })}>
          <span ref={healthRef} tabIndex={-1} className="flex flex-wrap items-center gap-x-2 outline-none" data-testid="mcp-app-health">
            <span className="font-bold">{formatMessage({ id: mcpAppHealthWordId(view) })}</span>
            {health.latencyMs !== null ? <span className="text-foreground-muted">{formatMessage({ id: "settings.mcpApp.probe.latency" }, { ms: health.latencyMs })}</span> : null}
            {/* How old the status is, as "checked 3 hours ago": the page checks by itself
                only when it is over an hour old (#587 site 9); the exact time is the title. */}
            {health.checkedAt ? (
              <time
                dateTime={health.checkedAt}
                title={formatDate(health.checkedAt, CHECKED_AT_FORMAT)}
                className="text-foreground-muted"
                data-testid="mcp-app-health-checked-at"
              >
                {formatMessage({ id: "settings.mcpApp.server.checkedAt" }, { when: formatRelativeTime(notInFuture(health.checkedAt), locale) ?? "" })}
                <span className="sr-only"> {formatDate(health.checkedAt, CHECKED_AT_FORMAT)}</span>
              </time>
            ) : null}
            {/* #587 site 9: an unreachable server is waiting on something
                outside Raft, so Check again ends its status line (managers
                only: the check is the same refresh as the tools' Refresh). */}
            {showsRecheck ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={onRefresh}
                onFocus={noteRecheckFocused}
                onBlur={noteRecheckBlurred}
                loading={refreshing}
                loadingLabel={formatMessage({ id: "statusLine.checking" })}
                data-testid="mcp-app-health-recheck"
              >
                {formatMessage({ id: "statusLine.recheck" })}
              </Button>
            ) : null}
          </span>
          {/* The server's own words only when it doesn't answer, as data (#wg-apps-ux:#58 mcp-11): not signed in isn't an
              error, and the status already says it. */}
          {health.error && mcpAppHealthReason(view) === "unreachable" ? (
            <span className="mt-1 block break-all font-mono text-mono-meta text-foreground" data-testid="mcp-app-health-facts-error">{health.error}</span>
          ) : null}
        </FactRow>
        <FactRow label={formatMessage({ id: "settings.mcpApp.server.tools" })}>
          <span className="flex flex-wrap items-center gap-1">
            <span>{formatMessage({ id: "settings.connectedApps.mcp.toolCount" }, { count: view.server.toolCount })}</span>
            {/* The tool catalogue doesn't update itself: Refresh, an icon
                button beside it (#587 site 9). */}
            {canManage ? (
              <Tooltip content={formatMessage({ id: "settings.mcpApp.server.refreshTooltip" })}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={onRefresh}
                  loading={refreshing}
                  loadingLabel={formatMessage({ id: "common.refreshing" })}
                  aria-label={formatMessage({ id: "settings.mcpApp.server.refresh" })}
                  data-testid="mcp-app-refresh"
                >
                  <RefreshCw aria-hidden="true" />
                </Button>
              </Tooltip>
            ) : null}
          </span>
          <McpAppToolList tools={view.server.tools} />
        </FactRow>
      </DescriptionList>
    </div>
  );
}

/** v6's three groups of tools, by the hints each tool declares: read-only, changes things, or neither said. */
type ToolGroup = "readOnly" | "writes" | "unmarked";
const TOOL_GROUPS: readonly ToolGroup[] = ["readOnly", "writes", "unmarked"];
const TOOL_GROUP_MESSAGE_ID: Record<ToolGroup, MessageId> = {
  readOnly: "settings.mcpApp.server.toolsReadOnly",
  writes: "settings.mcpApp.server.toolsWrites",
  unmarked: "settings.mcpApp.server.toolsUnmarked",
};
function toolGroupOf(tool: McpAppView["server"]["tools"][number]): ToolGroup {
  const hints = tool.annotations;
  if (hints?.readOnlyHint === true) return "readOnly";
  if (hints?.readOnlyHint === false || hints?.destructiveHint !== undefined) return "writes";
  return "unmarked";
}

/** The dot between the status line's parts: drawn, not text (as the Artifacts rows draw theirs). */
function StatusDot() {
  return <span aria-hidden="true" className="before:content-['·']" />;
}

/**
 * The Overview's tools (App detail v6's 「工具」 for a connected service; #wg-apps-ux:#23): what the App lets an agent
 * do, as its MCP server reports it.
 *
 * - The section's head: 工具, and App managers' Refresh tools at its end (not while the server is unreachable:
 *   Check again is the same refresh). Under it v6's line: listed as the server reports them, in its own words.
 * - Whether it answers (v6 is silent; AppFather, #23): one status line, the light, "Reachable · 14 tools · checked
 *   40 minutes ago". Why it can't be used (not signed in, a key missing, the server not answering) is the notice at
 *   the top of the details instead (McpAppStatusNotice, #wg-apps-ux:#58 mcp-10); here, until it is signed in, only
 *   that its tools show then.
 * - The tools in v6's groups (read-only, changes things, not marked), each a row: its name and its own description.
 *   The first eight, then Show all.
 *
 * In the account model (`modelTools`, spec §7) the list is the App's, whoever signed in first, as the server decides:
 * not known yet, 「登录后会显示它的工具」; the viewer's own account's while there is no shared one, said above it.
 *
 * Where it connects (the address, sign-in, transport) is in Basic information (McpAppServerInformation). Edit keeps
 * McpAppServerFacts (its fields): this is the Overview only.
 */
export function McpAppServerOverview({
  view,
  canManage,
  onRefresh,
  refreshing,
  statusRef,
  modelTools = null,
}: {
  /** The account model's tool list (`GET /mcp/apps/:id/accounts` `tools`); null: the App view's, as before. */
  modelTools?: McpModelTools | null;
  view: McpAppView;
  canManage: boolean;
  onRefresh: () => void;
  refreshing: boolean;
  /** The status line: where focus goes when the top notice's Check again goes away (the server answered). */
  statusRef?: RefObject<HTMLDivElement | null>;
}) {
  const { formatMessage, formatDate, locale } = useIntl();
  const titleId = useId();
  const { health } = view.server;
  // Why the App can't be used, from the server (`health.reason`, every viewer's; #wg-apps-ux:#51), is the details' top
  // notice: no status line under it here.
  const reason = mcpAppHealthReason(view);
  const reasonCopy = reason ? MCP_APP_REASON_COPY[reason] : null;
  const signInFirst = reasonCopy?.needsAccount === true;
  const unreachable = reason === "unreachable";
  // How old the status is, as "checked 3 hours ago": the page checks by itself only when it is over an hour old
  // (#587 site 9); the exact time is the title.
  const checkedAt = health.checkedAt ? (
    <time dateTime={health.checkedAt} title={formatDate(health.checkedAt, CHECKED_AT_FORMAT)} data-testid="mcp-app-health-checked-at">
      {formatMessage({ id: "settings.mcpApp.server.checkedAt" }, { when: formatRelativeTime(notInFuture(health.checkedAt), locale) ?? "" })}
      <span className="sr-only"> {formatDate(health.checkedAt, CHECKED_AT_FORMAT)}</span>
    </time>
  ) : null;
  const serverName = view.source.publisherName || view.profile.name;
  // An unknown list comes with no items (`{ known: false }`): no tools then, and the note below says why.
  const tools = useMemo(() => (modelTools
    ? (modelTools.known ? modelTools.items : []).map((tool) => (tool.description ? { name: tool.name, description: tool.description } : { name: tool.name }))
    : view.server.tools), [modelTools, view.server.tools]);
  const toolCount = modelTools ? tools.length : view.server.toolCount;
  // The model knows no tools until someone has signed in, whoever the account belongs to (spec §7).
  const toolsUnknown = modelTools !== null && !modelTools.known;
  return (
    <section aria-labelledby={titleId} className="@container stack-y-3" data-testid="mcp-app-server">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 stack-y-0.5">
          <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.mcpApp.server.tools" })}</h3>
          <Text.Sans size="small" variant="muted" render={<p />}>
            {helperText(formatMessage({ id: "settings.mcpApp.server.toolsAsReported" }, { name: serverName }), { why: "audience", about: "mcp tools" })}
          </Text.Sans>
        </div>
        {/* The catalogue doesn't update itself: Refresh tools, at the head of what it refreshes (#587 site 9). */}
        {canManage && !unreachable && !signInFirst ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            className="shrink-0"
            onClick={onRefresh}
            loading={refreshing}
            loadingLabel={formatMessage({ id: "common.refreshing" })}
            data-testid="mcp-app-refresh"
          >
            <RefreshCw aria-hidden="true" />
            {formatMessage({ id: "settings.mcpApp.server.refresh" })}
          </Button>
        ) : null}
      </div>
      {/* Why it can't be used is the notice at the top of the details (McpAppStatusNotice, #wg-apps-ux:#58 mcp-10): here
          only the tools, and that they show once it is signed in. */}
      {toolsUnknown ? (
        <Text.Sans size="small" variant="note" render={<p />} data-testid="mcp-app-tools-after-sign-in">
          {formatMessage({ id: "settings.mcpApp.server.toolsAfterSignIn" })}
        </Text.Sans>
      ) : signInFirst || unreachable ? (
        tools.length === 0 && signInFirst ? (
          <Text.Sans size="small" variant="note" render={<p />} data-testid="mcp-app-tools-after-sign-in">
            {formatMessage({ id: "settings.mcpApp.server.toolsAfterSignIn" })}
          </Text.Sans>
        ) : null
      ) : (
        <div ref={statusRef} tabIndex={-1} className="outline-none" data-testid="mcp-app-health" data-status={health.status}>
          <p className="flex flex-wrap items-center gap-x-2 text-callout text-foreground">
            <Status presence={health.status === "reachable" && reason === null ? "online" : "offline"} size="sm" aria-hidden="true" />
            <span className="font-semibold">{formatMessage({ id: mcpAppHealthWordId(view) })}</span>
            <StatusDot />
            <span>{formatMessage({ id: "settings.connectedApps.mcp.toolCount" }, { count: toolCount })}</span>
            {checkedAt ? <><StatusDot />{checkedAt}</> : null}
          </p>
        </div>
      )}
      {modelTools?.known && modelTools.source === "own_account" && tools.length > 0 ? (
        <Text.Sans size="small" variant="muted" render={<p />} data-testid="mcp-app-tools-own-account">
          {helperText(formatMessage({ id: "mcpModel.tools.ownAccount" }), { why: "audience", about: "mcp tools" })}
        </Text.Sans>
      ) : null}
      <McpAppToolGroups tools={tools} />
    </section>
  );
}

/** The tools in v6's groups: a card each with its name and count, a row per tool. The first eight, then Show all. */
function McpAppToolGroups({ tools }: { tools: McpAppView["server"]["tools"] }) {
  const { formatMessage } = useIntl();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  if (tools.length === 0) return null;
  const collapsible = tools.length > MCP_APP_TOOL_PREVIEW_COUNT;
  const limit = collapsible && !expanded ? MCP_APP_TOOL_PREVIEW_COUNT : tools.length;
  // The groups in order; the first `limit` tools across them are shown.
  const byGroup = TOOL_GROUPS.map((group) => ({ group, all: tools.filter((tool) => toolGroupOf(tool) === group) }));
  const groups = byGroup.map(({ group, all }, index) => {
    const before = byGroup.slice(0, index).reduce((sum, entry) => sum + entry.all.length, 0);
    return { group, count: all.length, shown: all.slice(0, Math.max(0, limit - before)) };
  }).filter((entry) => entry.shown.length > 0);
  return (
    <div className="stack-y-2">
      <div className="grid gap-3 @xl:grid-cols-2" data-testid="mcp-app-tools">
        {groups.map(({ group, count, shown }) => (
          <Card key={group} className="overflow-hidden" data-testid="mcp-app-tool-group" data-group={group}>
            <div className="border-b border-line-hairline bg-fill-subtle px-3.5 py-2 text-footnote font-semibold text-foreground">
              {formatMessage({ id: TOOL_GROUP_MESSAGE_ID[group] })} <span className="font-mono text-mono-meta font-normal">{count}</span>
            </div>
            <ul>
              {shown.map((tool) => {
                // A description is written for the model and can run to paragraphs: its first line, whole in a tooltip when cut.
                const description = tool.description?.trim().split("\n")[0] || tool.title || "";
                return (
                  <li key={tool.name} className="flex min-w-0 items-baseline gap-3 border-b border-line-hairline px-3.5 py-2 last:border-b-0" data-testid="mcp-app-tool">
                    <code className="shrink-0 font-mono text-mono-meta text-foreground">{tool.name}</code>
                    {description ? (
                      <Text.Sans size="small" variant="note" render={<span />} className="min-w-0 flex-1 text-end">
                        <TruncatedTooltip content={tool.description?.trim() || description} preset="plain" className="block truncate" testId="mcp-app-tool-description">
                          {description}
                        </TruncatedTooltip>
                      </Text.Sans>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Card>
        ))}
      </div>
      {collapsible ? (
        <Button type="button" size="md" variant="ghost" className="-ms-2.5" onClick={toggle} aria-expanded={expanded} data-testid="mcp-app-tools-toggle">
          {expanded
            ? formatMessage({ id: "settings.mcpApp.server.toolsCollapse" })
            : formatMessage({ id: "settings.mcpApp.server.toolsShowAll" }, { count: tools.length })}
        </Button>
      ) : null}
    </div>
  );
}

/** How many tools are shown before "Show all": a large catalogue (Notion has 65) is otherwise a wall. */
export const MCP_APP_TOOL_PREVIEW_COUNT = 8;

function McpAppToolList({ tools }: { tools: McpAppView["server"]["tools"] }) {
  const { formatMessage } = useIntl();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  if (tools.length === 0) return null;
  const collapsible = tools.length > MCP_APP_TOOL_PREVIEW_COUNT;
  const shown = collapsible && !expanded ? tools.slice(0, MCP_APP_TOOL_PREVIEW_COUNT) : tools;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="mcp-app-tools">
      {shown.map((tool) => (
        <Badge key={tool.name} appearance="outline" className="select-text">{tool.title || tool.name}</Badge>
      ))}
      {collapsible ? (
        <Button type="button" size="md" variant="ghost" onClick={toggle} aria-expanded={expanded} data-testid="mcp-app-tools-toggle">
          {expanded
            ? formatMessage({ id: "settings.mcpApp.server.toolsCollapse" })
            : formatMessage({ id: "settings.mcpApp.server.toolsShowAll" }, { count: tools.length })}
        </Button>
      ) : null}
    </span>
  );
}
