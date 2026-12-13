import { ListRow, ListRowBody, ListRowChevron, ListRowGroup, ListRowTitle, Text, helperText } from "@botiverse/raft-ui";
import type { AppAgentAccess, AppAgentAccessMode } from "@botiverse/raft-shared";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import api from "../../api/client";
import { isSecondFactorStepUpCancelled, withSecondFactorStepUp } from "../../components/settings/secondFactorStepUp";
import { closeToast, showToast } from "../../components/toastBridge";
import Banner from "../../components/ui/Banner";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import { AgentAccessAgentRow } from "./AgentAccessAgentRow";
import { AgentAccessChangeConfirm } from "./AgentAccessChangeConfirm";
import type { AgentAccessChangeAgent } from "./AgentAccessChangeConfirm";
import { AgentAccessDialog } from "./AgentAccessDialog";
import { AgentAccessScopeRow } from "./AgentAccessScopeRow";
import { AgentAccessCard } from "./AgentAccessCard";
import { formatNameList } from "../../apps/artifacts";
import type { SummaryNames } from "./agentAccessSummaryModel";
import { AgentAccessVouchRow } from "./AgentAccessVouchRow";
import { buildAgentAccessList } from "./agentAccessRows";
import type { AgentAccessRow } from "./agentAccessRows";
import { CARD_FACES, inlinePendingRows, turnedOffNames } from "./agentAccessSummaryModel";
import { takeAgentListReveal } from "./agentListReveal";
import { useAgentAccessRequests } from "./useAgentAccessRequests";
import { refusalSentenceOf } from "../../utils/apiErrorResponse";

/** "DD, Elon and Rosie" in the reader's language (formatNameList), or "DD, Elon and 3 more" (`summaryNames` gives two names then). */
function formatSummaryNames(intl: IntlShape, { names, more }: SummaryNames): string {
  return more > 0
    ? intl.formatMessage({ id: "apps.detail.access.summary.more" }, { first: names[0] ?? "", second: names[1] ?? "", count: more })
    : formatNameList(intl, names);
}

/** What changing an installation's range does (GET/PUT /integrations/installs/:installId/agent-access). */
type RangePreview = { mode: AppAgentAccessMode; turningOff: string[]; stayingOn: string[]; turningOn: string[]; stayingOff: string[] };

/** The confirmation open: a range change (with its preview) or the server vouch on. */
type PendingChange =
  | { kind: "range"; preview: RangePreview }
  | { kind: "vouch"; turningOn: string[]; stayingOff: string[] };

type ErrorResponse = { response?: { status?: number; data?: { error?: string; code?: string; preview?: RangePreview } } };

/** The App record's fields this section reads (GET /integrations/clients or /integrations/marketplace). */
export type AgentAccessAppRecord = {
  appType: "server_local" | "third_party_global";
  installationId?: string | null;
  serverVouched?: boolean;
};

/**
 * Where an App's agent access is changed. A Raft App's are the defaults; an MCP App (McpAppDetail)
 * has its own: the agent's assignment (`PUT /mcp/agents/:agentId/assignments/:appId`, `{ enabled }`)
 * and `PUT /mcp/apps/:id/server-vouch`, and its agents send no sign-in requests.
 */
export type AgentAccessRoutes = {
  /** One agent's switch: PUT with `{ enabled }`. */
  switchPath: (agentId: string) => string;
  /** The server vouch: PUT with `{ vouched }`. */
  vouchPath: string;
  /** The agents' own sign-in requests (GET /integrations/overview) are read and answered here. */
  requests: boolean;
};

/**
 * "Who can use it" on an installed App's detail (#proj-apps:#102): which of this Server's agents
 * can use the App, each signing in as itself, from the record's `agentAccess`. Another Server's
 * App has its range ("Available to": All agents or Selected agents; an owner or admin changes it,
 * asked to confirm in both directions); an App built here has the server vouch in its place (on
 * asks to confirm, as All agents). The agents' sign-in requests waiting for the viewer come first
 * (up to three, with Approve / Deny), then one card (App detail v6, `AgentAccessCard`): "All
 * agents" or "N agents", that each signs in as itself, their faces, and, for an owner or admin,
 * Edit. Edit opens the dialog: the range (or the vouch) at its head (cindyz 2026-11-30, in place of
 * #wg-apps-ux:#20's control in the card), then the list, one row per agent with a switch that acts
 * at once (turning one off offers Undo), so the detail's length doesn't grow with the agents.
 * An owner or admin sees every agent and who turned one off; anyone else reads the card alone (no
 * Edit; their sign-in requests still wait above it). Which switches the viewer may flip is the
 * server's `agentAccess.switchableAgentIds`. Nothing when the server sent no access (an older server).
 * An MCP App's detail draws the same section with its own `routes`.
 */
export function InstalledAppAgentAccess({
  appId,
  appName,
  record,
  access,
  serverName,
  onChanged,
  routes,
  usageLine = "apps.detail.usage.signInAsItself",
  editRef: givenEditRef,
}: {
  appId: string;
  appName: string;
  record: AgentAccessAppRecord | null | undefined;
  access: AppAgentAccess | null | undefined;
  serverName: string;
  /** Read the records again (the switches, the range, the vouch, which switches the viewer may flip). */
  onChanged: () => Promise<void> | void;
  /** Where the switches and the vouch are sent; absent: a Raft App's routes. */
  routes?: AgentAccessRoutes;
  /**
   * The section's line: a Raft App's says its agents sign in as themselves, never with anyone's account; an MCP App
   * has none (null): the title says what the section decides, and the accounts they use are its Accounts section's.
   */
  usageLine?: "apps.detail.usage.signInAsItself" | null;
  /** The card's Edit, where the range and the server vouch are, for a caller that moves focus onto it (an MCP App's Sharing: Go to Overview). */
  editRef?: RefObject<HTMLButtonElement | null>;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const titleId = useId();
  const cardTitleId = useId();
  const ownEditRef = useRef<HTMLButtonElement>(null);
  // Edit: focus goes back to it when the dialog closes.
  const chooseRef = givenEditRef ?? ownEditRef;
  const { capabilities } = useServerPermissions();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const agents = useAgentStore((s) => s.agents);
  const members = useServerStore((s) => s.members);
  const routeSwitchPath = routes?.switchPath;
  const switchPath = useCallback(
    (agentId: string) => (routeSwitchPath ? routeSwitchPath(agentId) : `/integrations/agents/${agentId}/apps/${appId}`),
    [appId, routeSwitchPath],
  );
  const vouchPath = routes?.vouchPath ?? `/integrations/clients/${appId}/server-vouch`;
  const { requests, reload: reloadRequests, withdrawn } = useAgentAccessRequests(routes?.requests === false ? null : appId);
  // A switch flipped whose own refresh hasn't landed yet: it shows as flipped until then, whatever an earlier refresh
  // (another switch's, sent before this write landed) reads. `writes` counts each agent's writes, so only the latest clears it.
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const writes = useRef(new Map<string, number>());
  const [busyAgents, setBusyAgents] = useState<ReadonlySet<string>>(new Set());
  const [busyRange, setBusyRange] = useState(false);
  const [error, setError] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(null);

  const isAdmin = capabilities.manageExternalAuth;
  const serverLocal = record?.appType === "server_local";
  const installationId = record?.installationId ?? null;
  const mode: AppAgentAccessMode = access?.mode ?? "all";
  const canChangeRange = capabilities.manageIntegrations && installationId !== null && access?.mode !== undefined;
  const list = useMemo(() => (access ? buildAgentAccessList({
    access,
    agents,
    members,
    requests,
    viewer: { userId, isAdmin },
    overrides,
  }) : null), [access, agents, isAdmin, members, overrides, requests, userId]);
  const total = access ? access.agentIds.length + access.exceptAgentIds.length : 0;
  // What the App reaches: an App built here's server vouch on reads as All agents, off as Selected agents.
  const reach: AppAgentAccessMode = serverLocal ? (record?.serverVouched === true ? "all" : "selected") : mode;
  const agentRef = useCallback((id: string): AgentAccessChangeAgent[] => {
    const agent = agents.find((candidate) => candidate.id === id);
    return agent ? [{ id, name: agent.displayName?.trim() || agent.name, avatarUrl: agent.avatarUrl }] : [];
  }, [agents]);

  const rowCount = list?.rows.length ?? 0;
  // Edit (owners and admins, App detail v6; anyone else reads the card): while there is something in its dialog, the
  // range or the vouch to change or an agent to switch.
  const rangeEditable = serverLocal ? isAdmin : canChangeRange;
  const canEdit = capabilities.manageIntegrations && (rangeEditable || rowCount > 0);
  // The dialog shows only while there is something in it (the access went, or the last switchable agent: it is gone,
  // and an error shows on the detail again).
  const listOpen = dialogOpen && canEdit;
  // The requests that need the viewer: up to three, the rest in Edit's dialog; with no dialog, all of them.
  const pending = useMemo(() => (list ? inlinePendingRows(list.rows, canEdit ? undefined : Infinity) : { rows: [], more: 0 }), [canEdit, list]);
  // The agents that can use it: for an owner or admin the list the dialog draws (a switch flipped there shows on the
  // card behind it), for anyone else the record's (their list is only the agents they may switch).
  const onIds = useMemo(() => (isAdmin && list
    ? list.rows.filter((row) => row.on).map((row) => row.agentId)
    : access?.agentIds ?? []), [access, isAdmin, list]);
  // The card's faces, in the member list's order; for an owner or admin, who is turned off (App on for every agent).
  const faces = useMemo(() => {
    const on = new Set(onIds);
    return agents.filter((agent) => on.has(agent.id)).slice(0, CARD_FACES).map((agent) => ({ agentId: agent.id, avatarUrl: agent.avatarUrl ?? null }));
  }, [agents, onIds]);
  const off = isAdmin && reach === "all" && list ? turnedOffNames(list.rows) : null;
  const cardDetail = off ? formatMessage({ id: "apps.detail.access.summary.turnedOffFor" }, { count: off.count, names: formatSummaryNames(intl, off) }) : null;

  // Added for selected agents: the detail opens on the list (agentListReveal), its dialog. The mark is taken when the
  // card is first drawn, which is once the access is read, whatever it holds: a detail with no row to show uses it up
  // rather than keeping it for a later opening. A later row count calls this again, with no mark left to take.
  const takeReveal = useCallback((node: HTMLDivElement | null) => {
    if (node && takeAgentListReveal(appId) && rowCount > 0 && capabilities.manageIntegrations) setDialogOpen(true);
  }, [appId, capabilities.manageIntegrations, rowCount]);
  // The dialog's errors are its own: opening or closing it starts without the last one.
  const changeDialogOpen = useCallback((open: boolean) => {
    setError("");
    setDialogOpen(open);
  }, []);
  const openDialog = useCallback(() => changeDialogOpen(true), [changeDialogOpen]);

  const markBusy = useCallback((agentId: string, busy: boolean) => {
    setBusyAgents((current) => {
      const next = new Set(current);
      if (busy) next.add(agentId);
      else next.delete(agentId);
      return next;
    });
  }, []);
  const setOverride = useCallback((agentId: string, value: boolean | null) => {
    setOverrides((current) => {
      const next = new Map(current);
      if (value === null) next.delete(agentId);
      else next.set(agentId, value);
      return next;
    });
  }, []);
  const refresh = useCallback(async () => {
    await Promise.all([onChanged(), reloadRequests()]);
  }, [onChanged, reloadRequests]);

  const switchAgent = useCallback(async function switchOne(row: AgentAccessRow, enabled: boolean, undoing = false): Promise<void> {
    setError("");
    const write = (writes.current.get(row.agentId) ?? 0) + 1;
    writes.current.set(row.agentId, write);
    markBusy(row.agentId, true);
    setOverride(row.agentId, enabled);
    try {
      await api.put(switchPath(row.agentId), { enabled });
      // Off withdrew the agent's requests to this App on the server; on left them. Not read again (useAgentAccessRequests).
      if (!enabled) withdrawn(row.agentId);
      if (!enabled && !undoing) {
        // Acts at once, no confirm (Warden): turning one off offers Undo.
        const toastId = showToast({
          title: formatMessage({ id: "apps.detail.access.turnedOffToast" }, { app: appName, agent: row.name }),
          type: "success",
          actionProps: {
            children: formatMessage({ id: "apps.detail.access.undo" }),
            onClick: () => {
              closeToast(toastId);
              void switchOne(row, true, true);
            },
          },
        });
      }
      await onChanged();
    } catch (err) {
      // The server's sentence (agent_access_blocked_by_admin only picked wording).
      setError(refusalSentenceOf(err) ?? formatMessage({ id: "apps.detail.access.switchFailed" }, { agent: row.name }));
    } finally {
      // Read back (or failed): the list shows what the server says, unless a later write is on its way.
      if (writes.current.get(row.agentId) === write) setOverride(row.agentId, null);
      markBusy(row.agentId, false);
    }
  }, [appName, formatMessage, markBusy, onChanged, setOverride, switchPath, withdrawn]);
  const handleSwitch = useCallback((row: AgentAccessRow, enabled: boolean) => { void switchAgent(row, enabled); }, [switchAgent]);

  const answerRequest = useCallback(async (row: AgentAccessRow, approve: boolean) => {
    if (!row.pending) return;
    setError("");
    markBusy(row.agentId, true);
    try {
      if (approve) {
        // Approving an App's access asks the approver's second step, as on the agent's Apps tab.
        await withSecondFactorStepUp(() => api.post(`/integrations/requests/${row.pending!.id}/approve`, { remember: true }), "agentAccess");
      } else {
        await api.post(`/integrations/requests/${row.pending.id}/deny`, {});
      }
      await refresh();
    } catch (err) {
      if (isSecondFactorStepUpCancelled(err)) return;
      setError(refusalSentenceOf(err) ?? formatMessage({ id: approve ? "agent.apps.approveFailed" : "agent.apps.denyFailed" }));
    } finally {
      markBusy(row.agentId, false);
    }
  }, [formatMessage, markBusy, refresh]);
  const handleApprove = useCallback((row: AgentAccessRow) => { void answerRequest(row, true); }, [answerRequest]);
  const handleDeny = useCallback((row: AgentAccessRow) => { void answerRequest(row, false); }, [answerRequest]);

  // The range: preview first, then confirm what it names.
  const requestRange = useCallback(async (next: AppAgentAccessMode) => {
    if (!installationId) return;
    setError("");
    setBusyRange(true);
    try {
      const { data } = await api.get<RangePreview>(`/integrations/installs/${installationId}/agent-access`, { params: { mode: next } });
      setPendingChange({ kind: "range", preview: { ...data, mode: next } });
    } catch {
      setError(formatMessage({ id: "apps.detail.access.previewFailed" }));
    } finally {
      setBusyRange(false);
    }
  }, [formatMessage, installationId]);
  const handleRequestRange = useCallback((next: AppAgentAccessMode) => { void requestRange(next); }, [requestRange]);

  // The server vouch on does what All agents does: it asks the same way (the agents a person turned off stay off).
  const handleVouchChange = useCallback(async (vouched: boolean) => {
    if (!access) return;
    if (vouched) {
      const off = new Set((access.turnedOff ?? []).map((entry) => entry.agentId));
      setPendingChange({ kind: "vouch", turningOn: access.exceptAgentIds.filter((id) => !off.has(id)), stayingOff: access.exceptAgentIds.filter((id) => off.has(id)) });
      return;
    }
    setError("");
    setBusyRange(true);
    try {
      await api.put(vouchPath, { vouched: false });
      await refresh();
    } catch (err) {
      setError(refusalSentenceOf(err) ?? formatMessage({ id: "settings.connectedApps.failedUpdateApp" }));
    } finally {
      setBusyRange(false);
    }
  }, [access, formatMessage, refresh, vouchPath]);

  const confirmChange = useCallback(async () => {
    if (!pendingChange) return;
    if (pendingChange.kind === "vouch") {
      await withSecondFactorStepUp(() => api.put(vouchPath, { vouched: true }), "agentAccess");
      await refresh();
      return;
    }
    const { preview } = pendingChange;
    const expected = preview.mode === "selected"
      ? { turningOff: preview.turningOff, stayingOn: preview.stayingOn }
      : { turningOn: preview.turningOn, stayingOff: preview.stayingOff };
    try {
      // Opening the App to every agent asks the second step, as installing does.
      await withSecondFactorStepUp(() => api.put(`/integrations/installs/${installationId}/agent-access`, { mode: preview.mode, expected }), "agentAccess");
    } catch (err) {
      const response = (err as ErrorResponse).response;
      // refusal-ok: by status and data: a 409 carrying the fresh preview.
      if (response?.status === 409 && response.data?.preview) {
        // The agents it changes moved since the preview: show the fresh lists, and say so.
        setPendingChange({ kind: "range", preview: { ...response.data.preview, mode: preview.mode } });
        throw new Error(formatMessage({ id: "apps.detail.access.confirm.changed" }));
      }
      throw err;
    }
    await refresh();
  }, [formatMessage, installationId, pendingChange, refresh, vouchPath]);
  const closeChange = useCallback(() => setPendingChange(null), []);

  if (!access || !list) return null;
  const confirm = pendingChange ? (() => {
    const off = pendingChange.kind === "range" && pendingChange.preview.mode === "selected";
    const changing = pendingChange.kind === "vouch" ? pendingChange.turningOn : off ? pendingChange.preview.turningOff : pendingChange.preview.turningOn;
    const staying = pendingChange.kind === "vouch" ? pendingChange.stayingOff : off ? pendingChange.preview.stayingOn : pendingChange.preview.stayingOff;
    return (
      <AgentAccessChangeConfirm
        direction={off ? "off" : "on"}
        appName={appName}
        {...(pendingChange.kind === "vouch" ? { body: "apps.detail.access.confirm.vouchBody" as const } : {})}
        changing={changing.flatMap(agentRef)}
        staying={staying.flatMap(agentRef)}
        onConfirm={confirmChange}
        onClose={closeChange}
      />
    );
  })() : null;

  return (
    <section aria-labelledby={titleId} className="stack-y-3" data-testid="connected-app-usage">
      <div className="stack-y-1">
        <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.usage.title" })}</h3>
        {usageLine ? (
          <Text.Sans size="small" variant="muted" data-testid="connected-app-usage-line">
            {helperText(formatMessage({ id: usageLine }), { why: "audience", about: "app agent access" })}
          </Text.Sans>
        ) : null}
      </div>
      {/* While the dialog is open the error is shown in it, where the switch was flipped. */}
      {error && !listOpen ? <Banner intent="warning" density="sm">{error}</Banner> : null}
      {pending.rows.length > 0 ? (
        // The sign-in requests waiting for the viewer need a decision: they stay here (up to three; the rest in the dialog).
        <ListRowGroup data-testid="agent-access-pending">
          {pending.rows.map((row) => (
            <AgentAccessAgentRow
              key={row.agentId}
              row={row}
              busy={busyAgents.has(row.agentId)}
              onSwitch={handleSwitch}
              onApprove={handleApprove}
              onDeny={handleDeny}
            />
          ))}
          {pending.more > 0 && canEdit ? (
            <ListRow variant="plain" onClick={openDialog} data-testid="agent-access-more-waiting">
              <ListRowBody>
                <ListRowTitle>{formatMessage({ id: "apps.detail.access.moreWaiting" }, { count: pending.more })}</ListRowTitle>
              </ListRowBody>
              <ListRowChevron />
            </ListRow>
          ) : null}
        </ListRowGroup>
      ) : null}
      {/* One card (App detail v6): who can use it, their faces, and Edit, which opens the range and the agents. */}
      <div ref={takeReveal}>
        <AgentAccessCard
          appName={appName}
          signsInAsItself={usageLine === "apps.detail.usage.signInAsItself"}
          reach={reach}
          // How many: the record's (the agent store may not hold every agent the server counts).
          onCount={access.agentIds.length}
          faces={faces}
          detail={cardDetail}
          noAgents={total === 0 ? formatMessage({ id: "apps.detail.access.noAgents" }, { server: serverName }) : null}
          {...(canEdit ? { onEdit: openDialog, editRef: chooseRef } : {})}
        />
      </div>
      {canEdit ? (
        <AgentAccessDialog
          open={listOpen}
          finalFocus={chooseRef}
          onOpenChange={changeDialogOpen}
          appName={appName}
          list={list}
          isAdmin={isAdmin}
          error={error}
          busyAgents={busyAgents}
          onSwitch={handleSwitch}
          onApprove={handleApprove}
          onDeny={handleDeny}
          head={serverLocal ? (
            isAdmin ? <AgentAccessVouchRow vouched={record?.serverVouched === true} busy={busyRange} titleId={cardTitleId} onChange={handleVouchChange} /> : null
          ) : canChangeRange ? (
            <AgentAccessScopeRow mode={mode} busy={busyRange} titleId={cardTitleId} onRequestChange={handleRequestRange} />
          ) : null}
        />
      ) : null}
      {confirm}
    </section>
  );
}
