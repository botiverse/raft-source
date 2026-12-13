import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { currentTimeMs } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { showToast } from "../../toastBridge";
import { refusalCodeOf } from "../../../utils/apiErrorResponse";
import { mcpAppErrorMessage, mcpAppViewForWeb, mcpSuggestionOffer, profileDraftFromView, profilePayload, sameHeaderNames } from "./mcpAppApi";
import type { McpAppProfileDraft, McpAppView, McpAppViewWire } from "./mcpAppApi";

const EMPTY_PROFILE: McpAppProfileDraft = { name: "", description: "", homepageUrl: "", category: "", whenToUse: "" };

/** How old an MCP App's status may be before opening its details checks it again (#587 site 9; the server's window too). */
const MCP_APP_STATUS_FRESH_MS = 60 * 60 * 1000;

function automaticCheckAnswerApplies(current: McpAppView, answer: McpAppView): boolean {
  if (current.id !== answer.id || current.server.endpointUrl !== answer.server.endpointUrl) return false;
  const shown = current.server.health.checkedAt;
  const answered = answer.server.health.checkedAt;
  return shown === null || (answered !== null && Date.parse(answered) >= Date.parse(shown));
}

function mcpAppStatusIsStale(checkedAt: string | null): boolean {
  if (!checkedAt) return true;
  const checkedAtMs = Date.parse(checkedAt);
  return Number.isNaN(checkedAtMs) || currentTimeMs() - checkedAtMs >= MCP_APP_STATUS_FRESH_MS;
}

/** Same messages as an ordinary App's logo; only the route differs. */
function logoErrorMessage(error: unknown, fallback: string): string {
  const message = (error as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
  return typeof message === "string" && message ? message : fallback;
}

/**
 * An existing MCP App's details as the panel (McpAppDetail) reads and edits them: the App view
 * (`GET /mcp/apps/:id`, once per id), the background status check on open, Refresh, and the
 * profile, address and header-name drafts its Edit saves in one PATCH.
 *
 * #587 site 9: opening the details checks the server once, in the background, when its status is
 * over an hour old (or it was never checked). The server deduplicates per App across everyone
 * (`force: false`), so many people opening at once send it one request. Managers only: the check
 * is the manager's refresh; a member's read-only view shows the last result. A failure is only the
 * status line: no error banner, no toast.
 */
export function useMcpAppView({ appId, canManage, onChanged }: {
  appId: string;
  canManage: boolean;
  /** The App changed (a save, a check, a logo, an account): the caller refreshes its list. */
  onChanged: () => void;
}) {
  const { formatMessage } = useIntl();
  const [view, setView] = useState<McpAppView | null>(null);
  const [loadingView, setLoadingView] = useState(true);
  const [profile, setProfile] = useState<McpAppProfileDraft>(EMPTY_PROFILE);
  const [endpointUrl, setEndpointUrl] = useState("");
  // An API-key App's required header names, as edited beside its address.
  const [editHeaderNames, setEditHeaderNames] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [logoUploading, setLogoUploading] = useState(false);
  // "Use the server's icon" (list-02): posting, or refused as unusable (the button goes and says why).
  const [serverIcon, setServerIcon] = useState<{ appId: string; state: "busy" | "unavailable" } | null>(null);
  const [applyingSuggestion, setApplyingSuggestion] = useState(false);

  // The App open now: a server-icon or Use its details answer for another one is dropped.
  const appIdRef = useRef(appId);
  useEffect(() => {
    appIdRef.current = appId;
  }, [appId]);

  // Bumped by each manual refresh and each App opened: an automatic check that answers after either
  // has nothing newer to say and is dropped.
  const checkGenerationRef = useRef(0);

  const applyView = useCallback((next: McpAppView) => {
    setView(next);
    setProfile(profileDraftFromView(next));
    setEndpointUrl(next.server.endpointUrl);
    setEditHeaderNames(next.server.requiredHeaderNames.length > 0 ? next.server.requiredHeaderNames : [""]);
  }, []);

  const autoCheck = useCallback(async (loaded: McpAppView) => {
    if (!canManage || !mcpAppStatusIsStale(loaded.server.health.checkedAt)) return;
    const generation = checkGenerationRef.current;
    try {
      const data = mcpAppViewForWeb((await api.post<McpAppViewWire>(`/mcp/apps/${loaded.id}/refresh`, { force: false })).data);
      if (generation !== checkGenerationRef.current) return;
      // Only the server's facts (health, tools) come from the check: a vouch, logo or profile saved
      // meanwhile stays, and drafts being edited are untouched. An answer for an address changed
      // meanwhile, or older than what the page shows, is dropped.
      setView((current) => (current && automaticCheckAnswerApplies(current, data) ? { ...current, server: data.server } : current));
      if (data.server.health.checkedAt !== loaded.server.health.checkedAt) onChanged();
    } catch {
      // The status line keeps the last result; Refresh and Check again still check on request.
    }
  }, [canManage, onChanged]);

  const loadView = useCallback(async (id: string) => {
    const generation = ++checkGenerationRef.current;
    setLoadingView(true);
    setError("");
    try {
      const data = mcpAppViewForWeb((await api.get<McpAppViewWire>(`/mcp/apps/${id}`)).data);
      // Another App opened meanwhile: its read is the one that lands.
      if (generation !== checkGenerationRef.current) return;
      applyView(data);
      void autoCheck(data);
    } catch (loadError) {
      if (generation === checkGenerationRef.current) setError(mcpAppErrorMessage(loadError, formatMessage));
    } finally {
      if (generation === checkGenerationRef.current) setLoadingView(false);
    }
  }, [applyView, autoCheck, formatMessage]);

  // Load the App once per id; a locale switch (new `formatMessage`) must not refetch.
  const loadViewForApp = useEffectEvent(loadView);
  useEffect(() => {
    void loadViewForApp(appId);
  }, [appId]);

  const reloadView = useCallback(async () => {
    if (!view) return;
    try {
      const data = mcpAppViewForWeb((await api.get<McpAppViewWire>(`/mcp/apps/${view.id}`)).data);
      // Accounts, the default, the agents and the catalogue change; a draft being edited does not.
      setView(data);
      onChanged();
    } catch (reloadError) {
      setError(mcpAppErrorMessage(reloadError, formatMessage));
    }
  }, [formatMessage, onChanged, view]);

  const handleProfileChange = useCallback((patch: Partial<McpAppProfileDraft>) => {
    setProfile((current) => ({ ...current, ...patch }));
  }, []);

  /** Edit's Cancel: the drafts go back to what the App has. */
  const resetDrafts = useCallback(() => {
    if (!view) return;
    setProfile(profileDraftFromView(view));
    setEndpointUrl(view.server.endpointUrl);
    setEditHeaderNames(view.server.requiredHeaderNames.length > 0 ? view.server.requiredHeaderNames : [""]);
    setError("");
  }, [view]);

  /** One PATCH for the profile and, for an App connected by its URL, its address and header names. True once saved. */
  const save = useCallback(async (): Promise<boolean> => {
    if (!canManage || saving || !view) return false;
    setError("");
    if (!profile.name.trim()) {
      setError(formatMessage({ id: "settings.mcpApp.error.nameRequired" }));
      return false;
    }
    setSaving(true);
    try {
      const endpointChanged = !view.source.maintainedByRaft && endpointUrl.trim() !== view.server.endpointUrl;
      const headerNamesChanged = !view.source.maintainedByRaft && view.server.authKind === "headers"
        && !sameHeaderNames(editHeaderNames, view.server.requiredHeaderNames);
      const names = editHeaderNames.map((name) => name.trim()).filter(Boolean);
      if (headerNamesChanged && names.length === 0) throw new Error(formatMessage({ id: "settings.mcpApp.error.headerNamesRequired" }));
      const data = mcpAppViewForWeb((await api.patch<McpAppViewWire>(`/mcp/apps/${view.id}`, {
        profile: profilePayload(profile),
        ...(endpointChanged ? { endpointUrl: endpointUrl.trim() } : {}),
        ...(headerNamesChanged ? { requiredHeaderNames: names } : {}),
      })).data);
      applyView(data);
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.saved" }) });
      onChanged();
      return true;
    } catch (saveError) {
      setError(saveError instanceof Error && !(saveError as { response?: unknown }).response
        ? saveError.message
        : mcpAppErrorMessage(saveError, formatMessage));
      return false;
    } finally {
      setSaving(false);
    }
  }, [applyView, canManage, editHeaderNames, endpointUrl, formatMessage, onChanged, profile, saving, view]);

  const handleUploadLogo = useCallback(async (file: File) => {
    if (!view) return;
    setLogoUploading(true);
    setError("");
    try {
      const formData = new FormData();
      formData.append("logo", file);
      const data = mcpAppViewForWeb((await api.post<McpAppViewWire>(`/mcp/apps/${view.id}/logo`, formData)).data);
      setView(data);
      onChanged();
    } catch (uploadError) {
      setError(logoErrorMessage(uploadError, formatMessage({ id: "settings.connectedApps.failedUploadLogo" })));
    } finally {
      setLogoUploading(false);
    }
  }, [formatMessage, onChanged, view]);

  const handleResetLogo = useCallback(async () => {
    if (!view) return;
    setLogoUploading(true);
    setError("");
    try {
      const data = mcpAppViewForWeb((await api.delete<McpAppViewWire>(`/mcp/apps/${view.id}/logo`)).data);
      setView(data);
      onChanged();
    } catch (resetError) {
      setError(logoErrorMessage(resetError, formatMessage({ id: "settings.connectedApps.failedResetLogo" })));
    } finally {
      setLogoUploading(false);
    }
  }, [formatMessage, onChanged, view]);

  /**
   * "Use the server's icon" (list-02): the server fetches the icon its MCP server suggested and stores it as the App's
   * logo; the answer is the App with that logo. A 409 `managed_mcp_server_icon_unavailable` (none, or not a usable
   * image) takes the button away and says so; anything else is the details' error.
   */
  const handleUseServerIcon = useCallback(async () => {
    if (!view || serverIcon?.appId === view.id) return;
    const appIdNow = view.id;
    setServerIcon({ appId: appIdNow, state: "busy" });
    setError("");
    try {
      const data = mcpAppViewForWeb((await api.post<McpAppViewWire>(`/mcp/apps/${appIdNow}/logo/server-icon`)).data);
      onChanged();
      setServerIcon((current) => (current?.appId === appIdNow ? null : current));
      if (appIdRef.current === appIdNow) setView(data);
    } catch (iconError) {
      const unavailable = refusalCodeOf((iconError as { response?: { data?: unknown } } | null)?.response?.data) === "managed_mcp_server_icon_unavailable";
      setServerIcon((current) => (current?.appId === appIdNow ? (unavailable ? { appId: appIdNow, state: "unavailable" } : null) : current));
      if (!unavailable && appIdRef.current === appIdNow) setError(mcpAppErrorMessage(iconError, formatMessage));
    }
  }, [formatMessage, onChanged, serverIcon, view]);

  const serverIconState = view && serverIcon?.appId === view.id ? serverIcon.state : null;
  const logoControls = useMemo(() => {
    if (!view || !canManage) return null;
    // Offered while the App has no logo of its own and its server suggested an icon; once refused, only why (and
    // not under a logo uploaded since).
    const offersServerIcon = view.server.suggested?.hasIcon === true && !view.profile.logoUrl;
    return {
      uploading: logoUploading || serverIconState === "busy",
      onUpload: (file: File) => { void handleUploadLogo(file); },
      onReset: () => { void handleResetLogo(); },
      serverIcon: offersServerIcon
        ? { busy: serverIconState === "busy", unavailable: serverIconState === "unavailable", onUse: () => { void handleUseServerIcon(); } }
        : null,
    };
  }, [canManage, handleResetLogo, handleUploadLogo, handleUseServerIcon, logoUploading, serverIconState, view]);

  /** What "Use its details" fills in now: only what the manager hasn't set (`mcpSuggestionOffer`); null for nothing. */
  const suggestionOffer = useMemo(
    () => (view && canManage ? mcpSuggestionOffer(view, { iconUnavailable: serverIconState === "unavailable" }) : null),
    [canManage, serverIconState, view],
  );

  /**
   * "Use its details" (list-02, Kirby #wg-apps-ux:#53): fills in what the offer has, each part on its own so one refusal
   * leaves the rest applied: the description and website in one PATCH, the name in another (a name taken by another
   * App is refused), then the server's icon stored as the logo (a 409 `managed_mcp_server_icon_unavailable` takes the
   * icon out of the offer). What was refused is said in the details' error line. Never on its own: a manager's press.
   */
  const applySuggestedDetails = useCallback(async () => {
    if (!view || !canManage || applyingSuggestion || !suggestionOffer) return;
    const offer = suggestionOffer;
    const appIdNow = view.id;
    const fields = {
      ...(offer.description ? { description: offer.description } : {}),
      ...(offer.homepageUrl ? { homepageUrl: offer.homepageUrl } : {}),
    };
    setApplyingSuggestion(true);
    setError("");
    const refused: string[] = [];
    // The App as the last write answered it.
    const answered: { view: McpAppView | null } = { view: null };
    const patchProfile = async (profilePatch: Partial<McpAppProfileDraft>) => {
      try {
        answered.view = mcpAppViewForWeb((await api.patch<McpAppViewWire>(`/mcp/apps/${appIdNow}`, { profile: profilePatch })).data);
      } catch (patchError) {
        refused.push(mcpAppErrorMessage(patchError, formatMessage));
      }
    };
    try {
      if (Object.keys(fields).length > 0) await patchProfile(fields);
      if (offer.name) await patchProfile({ name: offer.name });
      if (offer.icon) {
        try {
          answered.view = mcpAppViewForWeb((await api.post<McpAppViewWire>(`/mcp/apps/${appIdNow}/logo/server-icon`)).data);
        } catch (iconError) {
          if (refusalCodeOf((iconError as { response?: { data?: unknown } } | null)?.response?.data) === "managed_mcp_server_icon_unavailable") {
            setServerIcon({ appId: appIdNow, state: "unavailable" });
            refused.push(formatMessage({ id: "settings.mcpApp.profile.serverIconUnavailable" }));
          } else {
            refused.push(mcpAppErrorMessage(iconError, formatMessage));
          }
        }
      }
    } finally {
      setApplyingSuggestion(false);
    }
    const applied = answered.view;
    if (applied) onChanged();
    if (appIdRef.current !== appIdNow) return;
    if (applied) applyView(applied);
    if (refused.length > 0) setError(refused.join(" "));
    else if (applied) showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.saved" }) });
  }, [applyView, applyingSuggestion, canManage, formatMessage, onChanged, suggestionOffer, view]);

  const handleRefresh = useCallback(async () => {
    if (!view) return;
    checkGenerationRef.current += 1;
    setRefreshing(true);
    setError("");
    try {
      const data = mcpAppViewForWeb((await api.post<McpAppViewWire>(`/mcp/apps/${view.id}/refresh`)).data);
      // Health and the tool catalogue change; drafts being edited do not.
      setView(data);
      onChanged();
    } catch (refreshError) {
      setError(mcpAppErrorMessage(refreshError, formatMessage));
    } finally {
      setRefreshing(false);
    }
  }, [formatMessage, onChanged, view]);

  return {
    // Another App opened in the same details shows nothing of the last one while it is read.
    view: view?.id === appId ? view : null, loadingView, error, setError,
    profile, handleProfileChange, endpointUrl, setEndpointUrl, editHeaderNames, setEditHeaderNames, resetDrafts,
    saving, save, refreshing, handleRefresh, reloadView, logoControls, suggestionOffer, applyingSuggestion, applySuggestedDetails,
  };
}
