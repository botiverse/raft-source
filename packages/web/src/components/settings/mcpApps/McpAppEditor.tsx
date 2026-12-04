import { Button } from "@botiverse/raft-ui";
import { useCallback, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { useIntl } from "react-intl";
import { isAppWhenToUseTooLong } from "@botiverse/raft-shared";
import api from "../../../api/client";
import Banner from "../../ui/Banner";
import { showToast } from "../../toastBridge";
import { FormDialog } from "../../ui/FormDialog";
import { DialogCommit } from "../../ui/NarrowDialog";
import type { FormDialogSection } from "../../ui/FormDialog";
import { ConnectedAppEditorSection } from "../../../features/apps/connected-apps/ConnectedAppEditorSection";
import { McpAppProfileSection } from "./McpAppProfileSection";
import { McpAppServerCreate } from "./McpAppServerSection";
import { authKindForProbe, mcpAppErrorMessage, profilePayload } from "./mcpAppApi";
import type { McpAppProfileDraft, McpAppSectionId, McpAppView, McpProbeResult } from "./mcpAppApi";
import type { MessageId } from "../../../i18n/messages";

const EMPTY_PROFILE: McpAppProfileDraft = { name: "", description: "", homepageUrl: "", category: "", whenToUse: "" };

/** A new App's form: what can be filled in before it exists; its accounts and agents are its details', once it is added. */
const NEW_APP_SECTION_IDS = ["profile", "mcp_server"] as const satisfies readonly McpAppSectionId[];
type NewAppSectionId = typeof NEW_APP_SECTION_IDS[number];

const SECTION_LABEL_ID: Record<NewAppSectionId, MessageId> = {
  profile: "settings.connectedApps.section.profile",
  mcp_server: "settings.mcpApp.section.mcpServer",
};

/**
 * Add App ▸ Add a Custom MCP App: a server by its URL. Raft-maintained MCP Apps are installed from
 * the Marketplace, not made here. An existing MCP App's details are not here: they open in the
 * same details as every other App (McpAppDetail, #wg-apps-ux:#21), and `onCreated` hands the new
 * App over to them once it is added.
 *
 * Same shell as the ordinary App editor (FormDialog: head, section list with scroll sync, Add in
 * the footer): Profile · MCP Server. App managers only.
 */
export function McpAppEditor({
  onBrowseMarketplace,
  onClose,
  onCreated,
}: {
  /** The form's Browse Marketplace: the MCP Apps Raft maintains are installed there. */
  onBrowseMarketplace: () => void;
  onClose: () => void;
  /** The App was added: the caller refreshes its list and opens its details. */
  onCreated: (view: McpAppView) => void;
}) {
  const { formatMessage } = useIntl();
  const [profile, setProfile] = useState<McpAppProfileDraft>(EMPTY_PROFILE);
  const [endpointUrl, setEndpointUrl] = useState("");
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [useWithoutSignIn, setUseWithoutSignIn] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [headerNames, setHeaderNames] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleProfileChange = useCallback((patch: Partial<McpAppProfileDraft>) => {
    setProfile((current) => ({ ...current, ...patch }));
  }, []);

  const handleEndpointUrlChange = useCallback((value: string) => {
    setEndpointUrl(value);
    // A result is about the URL it was taken for; editing the URL means validating again.
    setProbe(null);
    setUseWithoutSignIn(false);
    setProbeError("");
  }, []);

  const handleValidate = useCallback(async () => {
    const url = endpointUrl.trim();
    if (!url) return;
    setProbing(true);
    setProbeError("");
    setProbe(null);
    setUseWithoutSignIn(false);
    try {
      const { data } = await api.post<McpProbeResult>("/mcp/probe", { endpointUrl: url });
      setProbe(data);
      if (data.outcome === "headers") setHeaderNames(data.suggestedHeaderNames?.length ? data.suggestedHeaderNames : ["Authorization"]);
    } catch (probeFailure) {
      setProbeError(mcpAppErrorMessage(probeFailure, formatMessage));
    } finally {
      setProbing(false);
    }
  }, [endpointUrl, formatMessage]);

  const handleSave = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError("");
    if (!profile.name.trim()) {
      setError(formatMessage({ id: "settings.mcpApp.error.nameRequired" }));
      return;
    }
    setSaving(true);
    try {
      if (!probe || probe.outcome === "unreachable") throw new Error(formatMessage({ id: "settings.mcpApp.error.validateFirst" }));
      const authKind = probe.outcome === "oauth" && probe.tools && useWithoutSignIn ? "none" : authKindForProbe(probe.outcome);
      const names = headerNames.map((name) => name.trim()).filter(Boolean);
      if (authKind === "headers" && names.length === 0) throw new Error(formatMessage({ id: "settings.mcpApp.error.headerNamesRequired" }));
      const { data } = await api.post<McpAppView>("/mcp/apps", {
        source: { kind: "url", endpointUrl: probe.endpointUrl },
        profile: profilePayload(profile),
        authKind,
        ...(authKind === "headers" ? { requiredHeaderNames: names } : {}),
      });
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: data.server.authKind === "none" ? "settings.mcpApp.createdReady" : "settings.mcpApp.createdNeedsConnection" }) });
      onCreated(data);
    } catch (saveError) {
      setError(saveError instanceof Error && !(saveError as { response?: unknown }).response
        ? saveError.message
        : mcpAppErrorMessage(saveError, formatMessage));
    } finally {
      setSaving(false);
    }
  }, [formatMessage, headerNames, onCreated, probe, profile, saving, useWithoutSignIn]);

  const sectionStatus = useMemo((): Record<NewAppSectionId, string> => {
    const serverStatus = (() => {
      if (!probe) return formatMessage({ id: "settings.mcpApp.status.notValidated" });
      if (probe.outcome === "ready") return formatMessage({ id: "settings.connectedApps.mcp.toolCount" }, { count: probe.tools?.count ?? 0 });
      if (probe.outcome === "oauth") return formatMessage({ id: "settings.mcpApp.authKind.oauth" });
      if (probe.outcome === "headers") return formatMessage({ id: "settings.mcpApp.authKind.headers" });
      return formatMessage({ id: "settings.mcpApp.server.healthUnreachable" });
    })();
    return {
      profile: formatMessage({ id: profile.name.trim() && profile.description.trim()
        ? "settings.connectedApps.editor.status.complete"
        : "settings.connectedApps.editor.status.needsDetails" }),
      mcp_server: serverStatus,
    };
  }, [formatMessage, probe, profile.description, profile.name]);

  const formSections = useMemo((): FormDialogSection[] => NEW_APP_SECTION_IDS.map((id) => ({
    id: `connected-app-editor-${id}`,
    label: formatMessage({ id: SECTION_LABEL_ID[id] }),
  })), [formatMessage]);

  return (
    <FormDialog
      narrow="sheet"
      testId="mcp-app-editor"
      bodyTestId="mcp-app-editor-content"
      navTestId="mcp-app-editor-rail"
      navLabel={formatMessage({ id: "settings.connectedApps.appEditorSectionsAriaLabel" })}
      sections={formSections}
      title={formatMessage({ id: "settings.mcpApp.newApp" })}
      closeLabel={formatMessage({ id: "settings.connectedApps.closeAppForm" })}
      onClose={onClose}
      onSubmit={handleSave}
      notice={error ? <Banner intent="warning" density="sm" data-testid="mcp-app-error">{error}</Banner> : null}
      footer={(
        <>
          <Button type="button" variant="ghost" size="lg" onClick={onClose}>
            {formatMessage({ id: "settings.common.cancel" })}
          </Button>
          <DialogCommit>{(inHead) => (
            <Button type="submit" disabled={saving || isAppWhenToUseTooLong(profile.whenToUse)} variant="accent" size={inHead ? "md" : "lg"} data-testid="mcp-app-save">
              {formatMessage({ id: saving ? "settings.common.saving" : "settings.connectedApps.addApp" })}
            </Button>
          )}</DialogCommit>
        </>
      )}
    >
      <ConnectedAppEditorSection sectionId="profile" title={formatMessage({ id: SECTION_LABEL_ID.profile })} status={sectionStatus.profile}>
        <McpAppProfileSection profile={profile} onChange={handleProfileChange} logoUrl={null} seed="new-mcp-app" disabled={false} logo={null} />
      </ConnectedAppEditorSection>
      <ConnectedAppEditorSection sectionId="mcp_server" title={formatMessage({ id: SECTION_LABEL_ID.mcp_server })} status={sectionStatus.mcp_server}>
        <McpAppServerCreate
          onBrowseMarketplace={onBrowseMarketplace}
          endpointUrl={endpointUrl}
          onEndpointUrlChange={handleEndpointUrlChange}
          onValidate={handleValidate}
          probing={probing}
          probe={probe}
          probeError={probeError}
          headerNames={headerNames}
          onHeaderNamesChange={setHeaderNames}
          useWithoutSignIn={useWithoutSignIn}
          onUseWithoutSignInChange={setUseWithoutSignIn}
        />
      </ConnectedAppEditorSection>
    </FormDialog>
  );
}
