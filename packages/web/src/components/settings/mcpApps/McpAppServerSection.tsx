import { RefreshCw } from "lucide-react";
import { Badge, Button, Card, DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm, Input, Status, Text, TextLink, helperText } from "@botiverse/raft-ui";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import { TruncatedTooltip } from "../../message/TruncatedTooltip";
import Banner from "../../ui/Banner";
import Tooltip from "../../ui/Tooltip";
import FormField from "../../ui/FormField";
import { McpAuthKindLabel } from "./McpAuthKindLabel";
import { McpHeaderNameList } from "./McpHeaderNameList";
import { McpServerUrlForm } from "./McpServerUrlForm";
import type { McpAppView, McpProbeResult } from "./mcpAppApi";
import type { MessageId } from "../../../i18n/messages";
import { formatRelativeTime } from "../../../utils/relativeTime";

/**
 * Create mode: a Custom MCP App is a server by its URL. The MCP Apps Raft maintains are installed
 * from the Marketplace; the line above the URL says so and links there.
 */
export function McpAppServerCreate({
  onBrowseMarketplace,
  endpointUrl,
  onEndpointUrlChange,
  onValidate,
  probing,
  probe,
  probeError,
  headerNames,
  onHeaderNamesChange,
  useWithoutSignIn,
  onUseWithoutSignInChange,
}: {
  onBrowseMarketplace: () => void;
  endpointUrl: string;
  onEndpointUrlChange: (value: string) => void;
  onValidate: () => void;
  probing: boolean;
  probe: McpProbeResult | null;
  probeError: string;
  headerNames: string[];
  onHeaderNamesChange: (names: string[]) => void;
  useWithoutSignIn: boolean;
  onUseWithoutSignInChange: (value: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <div className="stack-y-4">
      {/* The way to Raft's own MCP Apps, as a link alone: no sentence naming them (HelperText step 1). */}
      <p className="text-footnote" data-testid="mcp-app-marketplace-hint">
        <TextLink onClick={onBrowseMarketplace} variant="strong" data-testid="mcp-app-browse-marketplace">
          {formatMessage({ id: "apps.installed.browseMarketplace" })}
        </TextLink>
      </p>
      <McpServerUrlForm
        endpointUrl={endpointUrl}
        onEndpointUrlChange={onEndpointUrlChange}
        onValidate={onValidate}
        probing={probing}
        probe={probe}
        probeError={probeError}
        headerNames={headerNames}
        onHeaderNamesChange={onHeaderNamesChange}
        useWithoutSignIn={useWithoutSignIn}
        onUseWithoutSignInChange={onUseWithoutSignInChange}
      />
    </div>
  );
}

const HEALTH_MESSAGE_ID: Record<McpAppView["server"]["health"]["status"], MessageId> = {
  reachable: "settings.mcpApp.server.healthReachable",
  unreachable: "settings.mcpApp.server.healthUnreachable",
  unknown: "settings.mcpApp.server.healthUnknown",
};

const CHECKED_AT_FORMAT = { dateStyle: "medium", timeStyle: "short" } as const;

/** A server clock a little ahead of this one's reads as just now, never "in 1 minute". */
function notInFuture(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) || ms <= currentTimeMs() ? iso : new Date(currentTimeMs()).toISOString();
}

/**
 * Check again goes away under focus when the server answers: focus moves to the status (which then reads the new
 * status), not the page.
 */
function useRecheckFocusHandoff<T extends HTMLElement>(showsRecheck: boolean) {
  const statusRef = useRef<T>(null);
  const recheckFocusedRef = useRef(false);
  useLayoutEffect(() => {
    if (showsRecheck || !recheckFocusedRef.current) return;
    recheckFocusedRef.current = false;
    if (document.activeElement === null || document.activeElement === document.body) statusRef.current?.focus();
  }, [showsRecheck]);
  const noteRecheckFocused = useCallback(() => { recheckFocusedRef.current = true; }, []);
  // Some browsers blur an element as it is removed: forget the focus only
  // after the hand-off above has had its look.
  const noteRecheckBlurred = useCallback(() => {
    setTimeout(() => { recheckFocusedRef.current = false; }, 0);
  }, []);
  return { statusRef, noteRecheckFocused, noteRecheckBlurred };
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
            <span className="font-bold">{formatMessage({ id: HEALTH_MESSAGE_ID[health.status] })}</span>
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
          {health.error ? <span className="mt-1 block text-caption text-danger-strong">{health.error}</span> : null}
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
 *   40 minutes ago"; when the server doesn't answer, an orange Banner in its place: what that means, the server's
 *   own error, and Check again for App managers; a member reads that an admin can check again (Status › Name who
 *   can act).
 * - The tools in v6's groups (read-only, changes things, not marked), each a row: its name and its own description.
 *   The first eight, then Show all.
 *
 * Where it connects (the address, sign-in, transport) is in Basic information (McpAppServerInformation). Edit keeps
 * McpAppServerFacts (its fields): this is the Overview only.
 */
export function McpAppServerOverview({
  view,
  canManage,
  onRefresh,
  refreshing,
}: {
  view: McpAppView;
  canManage: boolean;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { formatMessage, formatDate, locale } = useIntl();
  const titleId = useId();
  const { health } = view.server;
  const unreachable = health.status === "unreachable";
  const showsRecheck = canManage && unreachable;
  const { statusRef, noteRecheckFocused, noteRecheckBlurred } = useRecheckFocusHandoff<HTMLDivElement>(showsRecheck);
  // How old the status is, as "checked 3 hours ago": the page checks by itself only when it is over an hour old
  // (#587 site 9); the exact time is the title.
  const checkedAt = health.checkedAt ? (
    <time dateTime={health.checkedAt} title={formatDate(health.checkedAt, CHECKED_AT_FORMAT)} data-testid="mcp-app-health-checked-at">
      {formatMessage({ id: "settings.mcpApp.server.checkedAt" }, { when: formatRelativeTime(notInFuture(health.checkedAt), locale) ?? "" })}
      <span className="sr-only"> {formatDate(health.checkedAt, CHECKED_AT_FORMAT)}</span>
    </time>
  ) : null;
  const serverName = view.source.publisherName || view.profile.name;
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
        {canManage && !unreachable ? (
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
      <div ref={statusRef} tabIndex={-1} className="outline-none" data-testid="mcp-app-health" data-status={health.status}>
        {unreachable ? (
          <Banner
            intent="warning"
            density="sm"
            live={false}
            title={formatMessage({ id: "settings.mcpApp.server.unreachableTitle" })}
            actions={showsRecheck ? (
              <Button
                type="button"
                variant="outline"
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
            ) : undefined}
            data-testid="mcp-app-unreachable"
          >
            {helperText(
              formatMessage({ id: canManage ? "settings.mcpApp.server.unreachableManager" : "settings.mcpApp.server.unreachableMember" }),
              { why: "recovery", about: "mcp server" },
            )}
          </Banner>
        ) : (
          <p className="flex flex-wrap items-center gap-x-2 text-callout text-foreground">
            <Status presence={health.status === "reachable" ? "online" : "offline"} size="sm" aria-hidden="true" />
            <span className="font-semibold">{formatMessage({ id: HEALTH_MESSAGE_ID[health.status] })}</span>
            <StatusDot />
            <span>{formatMessage({ id: "settings.connectedApps.mcp.toolCount" }, { count: view.server.toolCount })}</span>
            {checkedAt ? <><StatusDot />{checkedAt}</> : null}
          </p>
        )}
        {unreachable && (health.error || checkedAt) ? (
          // The server's own words (often a network error, in English) and when it was last tried: data, for whoever
          // fixes it.
          <Text.Sans size="small" variant="note" render={<p />} className="mt-2 flex flex-wrap gap-x-2 break-all" data-testid="mcp-app-health-error">
            {health.error ? <span className="font-mono text-mono-meta">{health.error}</span> : null}
            {checkedAt}
          </Text.Sans>
        ) : null}
      </div>
      <McpAppToolGroups tools={view.server.tools} />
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
        <Badge key={tool.name} appearance="outline">{tool.title || tool.name}</Badge>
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
