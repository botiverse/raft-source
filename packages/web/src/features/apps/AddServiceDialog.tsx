import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  InlineCode,
  Input,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowTitle,
  RadioGroup,
  RadioGroupItem,
  Spinner,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import { APP_NAME_MAX_LENGTH, managedMcpOAuthClientPolicy } from "@botiverse/raft-shared";
import type { ManagedMcpOAuthClientMode, MarketplaceMcpListing } from "@botiverse/raft-shared";
import api from "../../api/client";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { McpAccountAgentPicker } from "../../components/settings/mcpApps/McpAccountAgentPicker";
import { mcpPickerAgents, mcpPickerSummary } from "../../components/settings/mcpApps/mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerValue } from "../../components/settings/mcpApps/mcpAccountAgentRows";
import { ensureMcpAppEnabled } from "../../components/settings/mcpApps/mcpAccountsApi";
import { authKindForProbe, mcpAppErrorMessage, mcpAppViewForWeb, mcpProbeForWeb, profilePayload, suggestedAppName } from "../../components/settings/mcpApps/mcpAppApi";
import type { McpAccountKind, McpAppAccountAgent, McpAppView, McpAppViewWire, McpProbeResult, McpProbeWire } from "../../components/settings/mcpApps/mcpAppApi";
import { signsInWithoutClientSetup } from "../../components/settings/mcpApps/managedMcpOAuthClient";
import { McpOAuthDesktopNotice, McpOAuthOpenInBrowserButton } from "../../components/settings/mcpApps/McpOAuthDesktopNotice";
import { McpOAuthWaitingBanner } from "../../components/settings/mcpApps/McpOAuthWaitingBanner";
import { useMcpOAuthDesktopHandoff, useMcpOAuthSignIn } from "../../components/settings/mcpApps/useMcpOAuthSignIn";
import { useMcpAccountModelFlag } from "../../components/settings/mcpApps/accountModel/useMcpModelRead";
import type { McpOAuthOutcome, McpOAuthStartBody } from "../../components/settings/mcpApps/useMcpOAuthSignIn";
import Banner from "../../components/ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import { useAgentStore } from "../../store/agentStore";
import { getDomainFromUrl } from "./connected-apps/getDomainFromUrl";

/** Where the App comes from: Raft's listing of a connected service (Discover's Add), or an MCP URL (Add app ▸ Connect with an MCP URL). */
export type AddServiceSource = { kind: "listing"; listing: MarketplaceMcpListing } | { kind: "url" };

/** How the App signs in, as far as the dialog knows before it is made. */
type SignIn = "oauth" | "headers" | "none";

/** What `GET /mcp/app-templates` says about a listing's template (only what the dialog reads). */
interface TemplateFacts {
  key: string;
  authKind: SignIn;
  endpointUrl: string;
  oauthClientMode?: ManagedMcpOAuthClientMode;
}

/** How many tools show before "N more". */
const TOOLS_SHOWN = 6;

/**
 * A new account's agent picker before the App exists: every Agent the viewer has, none with an account
 * for it yet. Whether one is in an external channel isn't known until the App exists (its
 * `/account-agents`), so no row says so here.
 */
function newAppAgentRows(agentIds: readonly string[]): McpAppAccountAgent[] {
  return agentIds.map((agentId) => ({ agentId, inExternalChannels: false, appExplicitlyOff: false, appEnabled: false, personalAccount: null, sharedPin: null }));
}

/**
 * Adding a connected service, as v33 draws it: an MCP URL's "Connect with an MCP URL" (no Advanced
 * badge on the title: cindyz; the Add menu's line already says it is the advanced way)
 * (B1 mcp-url: the address and Check URL, then what is known: the host, how it signs in, its name,
 * the account type and Sign in with …; the order is address, Check, Sign in, then the tools, which
 * most services list only after a sign-in and which then show on the App's page; a server that
 * lists them without a token shows them here, as mcp-tools draws) and Discover's "Add {app}" (B1
 * add-notion: who makes it, what it does, the account type, which agents, Sign in with …). Nothing is
 * added before the last button: Sign in makes the App (`POST /mcp/apps`) and starts the account's
 * sign-in in the popup the press opened (`useMcpOAuthSignIn`'s `prepare`); once it connects the
 * dialog closes and the App's details open (`onAdded`).
 *
 * - Account type (Team account / My account, the per-App connect dialog's words) only while the
 *   Server flag `mcp_personal_accounts` is on (`personalAccounts`), and only for a service that signs
 *   in here; off, a team account that is everyone's (the server refuses a team sign-in that names
 *   agents then).
 * - Which agents: the account picker (McpAccountAgentPicker): a team account's All agents makes it
 *   the App's default; otherwise the chosen agents are pinned to it and get the App once it
 *   connects. My account gives it to the agents chosen.
 * - A service that takes an API key, or none, has Add: the key is entered on its page. So has one
 *   whose sign-in needs a client registered by hand (a registered-only template, a provider without
 *   automatic registration, an address that offers none: `signsInWithoutClientSetup`), decided
 *   before the press: it is made and opened on its page, where the client is asked. An OAuth address
 *   that lists its tools without a token offers "Use without signing in anyway" under its tools.
 * - While the App is being made the dialog can't close. A sign-in that doesn't finish leaves the
 *   App made: the button signs in again (to the same App), and closing opens its page. Connected but
 *   the App couldn't be turned on for the chosen agents: the dialog says so, and closing opens it.
 *   The App reaches `onAdded` once.
 */
export function AddServiceDialog({
  source,
  personalAccounts,
  onAdded,
  onClose,
}: {
  source: AddServiceSource;
  /** The Server flag `mcp_personal_accounts`: My account is offered. */
  personalAccounts: boolean;
  /** The App was made (signed in or not): the caller reads its lists again and opens its details. */
  onAdded: (view: McpAppView, signedIn: boolean) => void;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const urlFormId = useId();
  const typeId = useId();
  const pickerId = useId();
  const storeAgents = useAgentStore((state) => state.agents);
  const listing = source.kind === "listing" ? source.listing : null;

  // An MCP URL: its address, then what checking it found.
  const [endpointUrl, setEndpointUrl] = useState("");
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [urlError, setUrlError] = useState("");
  const [name, setName] = useState("");
  const [toolsOpen, setToolsOpen] = useState(false);
  // An OAuth server that lists its tools without a token may be added without a sign-in (authKind "none"), as the
  // old form allowed: a quiet choice under its tools, never the default.
  const [withoutSignIn, setWithoutSignIn] = useState(false);
  // A listing: how its template signs in.
  const [template, setTemplate] = useState<TemplateFacts | null>(null);
  const [templateError, setTemplateError] = useState("");

  const [kind, setKind] = useState<McpAccountKind>("shared");
  const [sharedValue, setSharedValue] = useState<McpPickerValue>({ allAgents: true, agentIds: [] });
  const [personalValue, setPersonalValue] = useState<McpPickerValue>({ allAgents: false, agentIds: [] });
  // The App once made: a second press signs in to it again instead of making another.
  const [made, setMade] = useState<McpAppView | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!listing) return undefined;
    let live = true;
    api.get<{ templates: TemplateFacts[] }>("/mcp/app-templates")
      .then(({ data }) => {
        if (!live) return;
        const found = data.templates.find((entry) => entry.key === listing.templateKey);
        if (found) setTemplate(found);
        else setTemplateError(formatMessage({ id: "settings.mcpApp.error.generic" }));
      })
      .catch((fetchError: unknown) => { if (live) setTemplateError(mcpAppErrorMessage(fetchError, formatMessage)); });
    return () => { live = false; };
  }, [formatMessage, listing]);

  const appName = listing ? listing.name : name.trim();
  const host = listing ? (template ? getDomainFromUrl(template.endpointUrl) : null) : probe ? getDomainFromUrl(probe.endpointUrl) : null;
  // Without a token it still lists tools: it may be added without a sign-in.
  const canSkipSignIn = probe?.outcome === "oauth" && (probe.tools?.count ?? 0) > 0;
  const probeSignIn: SignIn | null = probe && probe.outcome !== "unreachable" ? authKindForProbe(probe.outcome) : null;
  const signIn: SignIn | null = listing
    ? template?.authKind ?? null
    : canSkipSignIn && withoutSignIn ? "none" : probeSignIn;
  const oauth = signIn === "oauth";
  // Its sign-in needs a client registered by hand (a registered-only template, a provider without automatic
  // registration, an address that offers none): the button is Add, and its page asks for the client. Raft's own
  // client for a provider isn't known before the App exists, so such a provider goes to its page too.
  const endpointForClient = listing ? template?.endpointUrl ?? null : probe?.endpointUrl ?? null;
  const needsClientSetup = oauth && (
    !signsInWithoutClientSetup({ mode: listing ? template?.oauthClientMode ?? "either" : "either", policy: managedMcpOAuthClientPolicy(endpointForClient ?? ""), raftClient: false })
    || (!listing && probe?.oauth?.registration === "manual_required"));
  // The account model (#wg-apps-ux:#61): the App is made here and its first account connected on its page (App detail
  // › 账号); the older sign-in here would write the retired tables.
  const accountModel = useMcpAccountModelFlag();
  const signsInHere = oauth && !needsClientSetup && !accountModel;
  // Raft Desktop: the sign-in can't finish here, so nothing is asked or made for it: the notice and Open in browser
  // (the web app's Apps page, Discover for a listing; adding by URL has no address) take the form's place.
  const handoff = useMcpOAuthDesktopHandoff("", listing ? "?tab=discover" : "");
  const desktopHandoff = signsInHere ? handoff : null;
  const offerPersonal = signsInHere && personalAccounts && !desktopHandoff;
  const accountKind: McpAccountKind = offerPersonal ? kind : "shared";

  const agents = useMemo((): McpPickerAgent[] => mcpPickerAgents(newAppAgentRows(storeAgents.map((agent) => agent.id)), storeAgents), [storeAgents]);
  const account = useMemo((): McpPickerAccount => ({ kind: accountKind, connectionId: "" }), [accountKind]);
  const value = accountKind === "shared" ? sharedValue : personalValue;
  const handlePicker = useCallback((next: McpPickerValue) => {
    if (accountKind === "shared") setSharedValue(next);
    else setPersonalValue(next);
  }, [accountKind]);
  const handleKind = useCallback((next: unknown) => setKind(next === "personal" ? "personal" : "shared"), []);

  // The App reaches the caller once: whichever of connecting, Add or Close comes first.
  const reportedRef = useRef(false);
  const report = useCallback((view: McpAppView, signedIn: boolean) => {
    if (reportedRef.current) return;
    reportedRef.current = true;
    onAdded(view, signedIn);
  }, [onAdded]);
  // Signed in, but the App couldn't be turned on for the chosen agents: closing reports it as signed in.
  const [connected, setConnected] = useState(false);

  const handleOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind !== "connected" || !made) {
      setAdding(false);
      setError(formatMessage({ id: "apps.addService.signInIncomplete" }, { app: appName }));
      return;
    }
    const view = made;
    setConnected(true);
    // A team account pinned to chosen agents: those without the App get it now, as the Accounts section's Connect does.
    const enable = accountKind === "shared" && personalAccounts && !sharedValue.allAgents
      ? mcpPickerSummary(account, agents, sharedValue).needsEnable.map((agent) => agent.agentId)
      : [];
    ensureMcpAppEnabled(view.id, enable)
      .then(() => report(view, true))
      .catch((enableError: unknown) => {
        // Its account is connected; say what didn't happen, and let Close take it to its page.
        setAdding(false);
        setError(formatMessage({ id: "apps.addService.enableFailed" }, { app: appName, reason: mcpAppErrorMessage(enableError, formatMessage) }));
      });
  }, [account, accountKind, agents, appName, formatMessage, made, personalAccounts, report, sharedValue]);
  const handleStartError = useCallback((startError: unknown) => {
    setAdding(false);
    setError(mcpAppErrorMessage(startError, formatMessage));
  }, [formatMessage]);
  const signInFlow = useMcpOAuthSignIn({ appId: made?.id ?? "", onOutcome: handleOutcome, onStartError: handleStartError });

  // While `POST /mcp/apps` runs the dialog can't close: an App made after a close would reach no one.
  const [making, setMaking] = useState(false);
  // Makes the App, once: from the listing's template, or from the checked URL with the name typed.
  const makeApp = useCallback(async (): Promise<McpAppView> => {
    if (made) return made;
    const body = listing
      ? {
        source: { kind: "template", templateKey: listing.templateKey },
        profile: profilePayload({ name: listing.name, description: listing.description ?? "", homepageUrl: listing.homepageUrl, category: listing.category, whenToUse: "" }),
      }
      : {
        source: { kind: "url", endpointUrl: probe!.endpointUrl },
        // What the server says it is and where its website is (list-02): the App's profile starts from them.
        profile: profilePayload({ name: appName, description: probe!.suggested?.description ?? "", homepageUrl: probe!.suggested?.websiteUrl ?? "", category: "", whenToUse: "" }),
        authKind: signIn!,
        ...(probe!.outcome === "headers" ? { requiredHeaderNames: probe!.suggestedHeaderNames?.length ? probe!.suggestedHeaderNames : ["Authorization"] } : {}),
      };
    setMaking(true);
    try {
      const data = mcpAppViewForWeb((await api.post<McpAppViewWire>("/mcp/apps", body)).data);
      setMade(data);
      return data;
    } finally {
      setMaking(false);
    }
  }, [appName, listing, made, probe, signIn]);

  const handleCheck = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = endpointUrl.trim();
    if (!url || checking) return;
    setChecking(true);
    setUrlError("");
    try {
      const data = mcpProbeForWeb((await api.post<McpProbeWire>("/mcp/probe", { endpointUrl: url })).data);
      if (data.outcome === "unreachable") {
        setUrlError(data.error?.code === "managed_mcp_endpoint_blocked"
          ? formatMessage({ id: "settings.mcpApp.error.endpointBlocked" })
          : formatMessage({ id: "apps.addService.unreachable" }));
        return;
      }
      setProbe(data);
      setWithoutSignIn(false);
      // The name the server gives itself (list-02: its title, else its name), else its handshake's name, else its host.
      // The server cuts the first two to an App name's limit; a host can be longer, so it is cut here, in the field
      // the person can still edit, rather than refused at save.
      const host = Array.from(getDomainFromUrl(data.endpointUrl) ?? "").slice(0, APP_NAME_MAX_LENGTH).join("");
      setName(suggestedAppName(data.suggested) || data.serverInfo?.name?.trim() || host || "");
    } catch (probeError) {
      setUrlError(mcpAppErrorMessage(probeError, formatMessage));
    } finally {
      setChecking(false);
    }
  }, [checking, endpointUrl, formatMessage]);

  const handleBack = useCallback(() => {
    setProbe(null);
    setWithoutSignIn(false);
    setError("");
    setToolsOpen(false);
  }, []);

  const handleSubmit = useCallback(() => {
    if (adding || connected || !appName) return;
    setError("");
    setAdding(true);
    if (!signsInHere) {
      // No sign-in here (none, an API key, or a client registered by hand): made, then its page asks for the rest.
      makeApp()
        .then((view) => report(view, false))
        .catch((addError: unknown) => {
          setAdding(false);
          setError(mcpAppErrorMessage(addError, formatMessage));
        });
      return;
    }
    const startBody: McpOAuthStartBody = accountKind === "personal"
      ? { kind: "personal", name: appName, makeDefault: false, oauthClient: null, intent: { agentIds: personalValue.agentIds } }
      : {
        ...(personalAccounts ? { kind: "shared" as const } : {}),
        name: appName,
        // Flag off a team sign-in can't name agents: the first account is everyone's.
        makeDefault: personalAccounts ? sharedValue.allAgents : true,
        oauthClient: null,
        ...(personalAccounts && !sharedValue.allAgents && sharedValue.agentIds.length > 0 ? { intent: { agentIds: sharedValue.agentIds } } : {}),
      };
    // The popup opens in this press; the App is made before the sign-in starts (`prepare`).
    void signInFlow.start(startBody, async () => (await makeApp()).id);
  }, [accountKind, adding, appName, connected, formatMessage, makeApp, personalAccounts, personalValue.agentIds, report, sharedValue, signInFlow, signsInHere]);

  const handleCancelSignIn = useCallback(() => {
    signInFlow.cancel();
    setAdding(false);
  }, [signInFlow]);
  // Closing after the App was made still opens its page: it is on this Server now. Not while it is being made.
  const handleClose = useCallback(() => {
    if (making) return;
    signInFlow.cancel();
    if (made) report(made, connected);
    else onClose();
  }, [connected, made, making, onClose, report, signInFlow]);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) handleClose();
  }, [handleClose]);
  const handleUrl = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setEndpointUrl(event.target.value);
    setUrlError("");
  }, []);
  const handleName = useCallback((event: ChangeEvent<HTMLInputElement>) => setName(event.target.value), []);
  const showAllTools = useCallback(() => setToolsOpen(true), []);

  const urlStep = source.kind === "url" && probe === null;
  const closeLabel = formatMessage({ id: "common.close" });
  const title = listing
    ? formatMessage({ id: "apps.addService.addTitle" }, { app: listing.name })
    : urlStep ? formatMessage({ id: "settings.mcpApp.register.mcpServer" }) : appName || host || "";
  const waiting = signInFlow.waiting;
  const busy = adding || signInFlow.starting || waiting;
  const loadingTemplate = listing !== null && template === null && !templateError;
  const tools = probe?.tools ?? null;
  const shownTools = tools ? (toolsOpen ? tools.names : tools.names.slice(0, TOOLS_SHOWN)) : [];
  // What each tool does, in its server's words (mcp-08): a description is written for the model and can run to
  // paragraphs, so its first line, else its title; none from an older server.
  const toolText = useMemo(() => new Map((tools?.items ?? []).map((item) => {
    const whole = item.description?.trim() || item.title?.trim() || "";
    return [item.name, { line: item.description?.trim().split("\n")[0] || item.title?.trim() || "", whole }];
  })), [tools]);
  const moreTools = tools ? tools.names.length - shownTools.length : 0;

  const found = probe ? (
    oauth
      ? tools && tools.count > 0
        ? formatMessage({ id: "apps.addService.foundToolsSignIn" }, { count: tools.count, host: host ?? "", app: appName || host || "" })
        : formatMessage({ id: "apps.addService.signInNoTools" }, { host: host ?? "", app: appName || host || "" })
      : signIn === "headers"
        ? formatMessage({ id: "apps.addService.apiKey" }, { host: host ?? "" })
        : tools && tools.count > 0
          ? formatMessage({ id: "apps.addService.foundTools" }, { count: tools.count, host: host ?? "" })
          : formatMessage({ id: "apps.addService.foundNoTools" }, { host: host ?? "" })
  ) : null;

  const submitLabel = signsInHere
    ? formatMessage({ id: "settings.mcpApp.accounts.signInWith" }, { app: appName || host || "" })
    : formatMessage({ id: "apps.card.add" });

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        className={urlStep ? "max-w-md" : "max-w-xl"}
        aria-labelledby={titleId}
        data-testid="apps-add-service-dialog"
        data-step={urlStep ? "url" : "choose"}
        title={title}
        titleId={titleId}
        closeLabel={closeLabel}
        header={null}
      >
        <DialogActions as={DialogHeader}>
          <span className="flex min-w-0 items-center gap-2">
            {urlStep ? null : <ConnectedAppLogo name={appName || host || "?"} logoUrl={listing?.logoUrl ?? null} seed={listing?.templateKey ?? probe?.endpointUrl ?? appName} size="sm" />}
            <DialogTitle id={titleId} className="min-w-0 truncate">{title}</DialogTitle>
          </span>
          <DialogClose aria-label={closeLabel} disabled={making} />
        </DialogActions>
        <DialogBody className="grid gap-4 font-normal">
          {urlStep ? (
            <form id={urlFormId} onSubmit={handleCheck} noValidate>
              <Field invalid={urlError !== ""}>
                <FieldLabel>{formatMessage({ id: "apps.addService.urlLabel" })}</FieldLabel>
                <Input
                  type="url"
                  aria-required="true"
                  value={endpointUrl}
                  onChange={handleUrl}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={checking}
                  data-invalid={urlError !== "" || undefined}
                  className="font-mono"
                  data-testid="apps-add-service-url"
                />
                {urlError ? (
                  <FieldError match data-testid="apps-add-service-url-error">{urlError}</FieldError>
                ) : null}
              </Field>
            </form>
          ) : (
            <>
              {listing ? (
                <div className="grid gap-2">
                  <Text.Sans size="caption" variant="note" data-testid="apps-add-service-source">
                    {[listing.publisherName ? formatMessage({ id: "apps.card.sourceBy" }, { publisher: listing.publisherName }) : null, host].filter(Boolean).join(" · ")}
                  </Text.Sans>
                  {listing.description ? <Text.Sans size="small">{listing.description}</Text.Sans> : null}
                </div>
              ) : null}
              {found ? <Banner intent="success" density="sm" data-testid="apps-add-service-found">{found}</Banner> : null}
              {templateError ? <Banner intent="warning" density="sm">{templateError}</Banner> : null}
              {loadingTemplate ? <div className="flex justify-center py-4"><Spinner /></div> : null}
              {probe && !desktopHandoff ? (
                <Field>
                  <FieldLabel>{formatMessage({ id: "apps.addService.nameLabel" })}</FieldLabel>
                  <Input value={name} onChange={handleName} disabled={busy || made !== null} aria-required="true" data-testid="apps-add-service-name" />
                </Field>
              ) : null}
              {/* What the server says it is (list-02), as a listing's description: its own words as plain text, three lines
                  at most. In a wrapper: the body is a grid that scrolls, and a clamped (overflow-hidden) grid item's
                  minimum height is 0, so on its own it was squeezed to nothing in a dialog taller than the window. */}
              {probe?.suggested?.description ? (
                <div className="min-w-0">
                  <Text.Sans size="small" variant="note" className="line-clamp-3 break-words" data-testid="apps-add-service-description">
                    {probe.suggested.description}
                  </Text.Sans>
                </div>
              ) : null}
              {tools && tools.names.length > 0 ? (
                <div className="grid gap-2" data-testid="apps-add-service-tools">
                  <Text.Sans size="small" className="font-bold">{formatMessage({ id: "apps.addService.toolsLabel" })}</Text.Sans>
                  {/* The tools as the service lists them: each name, and what it does in the service's own words when
                      the check sends them (design B1 mcp-tools, #wg-apps-ux:#58 mcp-08). */}
                  <ListRowGroup>
                    {shownTools.map((tool) => {
                      const text = toolText.get(tool);
                      return (
                        <ListRow key={tool} variant="plain" interactive={false} data-testid="apps-add-service-tool">
                          <ListRowBody>
                            <ListRowTitle><InlineCode>{tool}</InlineCode></ListRowTitle>
                            {/* The server's own words, as plain text, cut at two lines; the whole description on hover (#wg-apps-ux:#56). */}
                            {text?.line ? <ListRowDescription className="line-clamp-2 break-words" title={text.whole} data-testid="apps-add-service-tool-description">{text.line}</ListRowDescription> : null}
                          </ListRowBody>
                        </ListRow>
                      );
                    })}
                    {moreTools > 0 ? (
                      <ListRow variant="plain" onClick={showAllTools} data-testid="apps-add-service-more-tools">
                        <ListRowBody><ListRowTitle>{formatMessage({ id: "apps.addService.moreTools" }, { count: moreTools })}</ListRowTitle></ListRowBody>
                      </ListRow>
                    ) : null}
                  </ListRowGroup>
                  {canSkipSignIn ? (
                    <label className="flex items-start gap-2" data-testid="apps-add-service-without-sign-in">
                      <Checkbox checked={withoutSignIn} onCheckedChange={setWithoutSignIn} disabled={busy || made !== null} className="mt-0.5 shrink-0" data-testid="apps-add-service-without-sign-in-check" />
                      <span className="grid min-w-0 gap-0.5">
                        <Text.Sans size="small">{formatMessage({ id: "settings.mcpApp.probe.useWithoutSignIn" })}</Text.Sans>
                        <Text.Sans size="caption" variant="muted">
                          {helperText(formatMessage({ id: "settings.mcpApp.probe.useWithoutSignInHint" }), { why: "consequence", about: "sign-in" })}
                        </Text.Sans>
                      </span>
                    </label>
                  ) : null}
                </div>
              ) : null}
              {offerPersonal ? (
                <div className="grid gap-2">
                  <div id={typeId}><Text.Sans size="small" className="font-bold">{formatMessage({ id: "apps.addService.accountType" })}</Text.Sans></div>
                  <RadioGroup value={kind} onValueChange={handleKind} disabled={busy || made !== null} aria-labelledby={typeId} className="gap-2" data-testid="apps-add-service-account-type">
                    {(["shared", "personal"] as const).map((option) => (
                      <label key={option} className="flex items-start gap-2">
                        <RadioGroupItem value={option} aria-label={formatMessage({ id: option === "shared" ? "apps.addService.team" : "apps.addService.mine" })} className="mt-0.5 shrink-0" data-testid={`apps-add-service-account-${option}`} />
                        <span className="grid min-w-0 gap-0.5">
                          <Text.Sans size="small" className="font-bold">{formatMessage({ id: option === "shared" ? "apps.addService.team" : "apps.addService.mine" })}</Text.Sans>
                          <Text.Sans size="caption" variant="muted">
                            {helperText(formatMessage({ id: option === "shared" ? "settings.mcpApp.accounts.whoseTeamHint" : "settings.mcpApp.accounts.whoseMineHint" }), { why: "audience", about: "account" })}
                          </Text.Sans>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                </div>
              ) : null}
              {/* Which agents: flag off a shared account is everyone's, so there is nothing to choose. */}
              {signsInHere && personalAccounts && !desktopHandoff ? (
                <div className="grid gap-2">
                  <div id={pickerId}><Text.Sans size="small" className="font-bold">{formatMessage({ id: "apps.addService.whichAgents" })}</Text.Sans></div>
                  <McpAccountAgentPicker key={accountKind} account={account} agents={agents} value={value} onChange={handlePicker} disabled={busy || made !== null} aria-labelledby={pickerId} />
                </div>
              ) : null}
              {desktopHandoff ? <McpOAuthDesktopNotice data-testid="apps-add-service-desktop" /> : null}
              {error ? <Banner intent="warning" density="sm" data-testid="apps-add-service-error">{error}</Banner> : null}
              {waiting ? (
                <McpOAuthWaitingBanner blocked={signInFlow.blocked} inBrowser={signInFlow.inBrowser} onOpenSignInPage={signInFlow.openSignInPage} onCancel={handleCancelSignIn} data-testid="apps-add-service-waiting" />
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          {urlStep ? (
            <DialogClose render={<Button size="lg" variant="ghost" />} disabled={making}>{formatMessage({ id: "common.confirm.cancel" })}</DialogClose>
          ) : source.kind === "url" && made === null ? (
            <Button type="button" size="lg" variant="ghost" onClick={handleBack} disabled={busy} data-testid="apps-add-service-back">
              {formatMessage({ id: "apps.addService.back" })}
            </Button>
          ) : (
            <Button type="button" size="lg" variant="ghost" onClick={handleClose} disabled={making} data-testid="apps-add-service-cancel">
              {formatMessage({ id: made ? "common.close" : "common.confirm.cancel" })}
            </Button>
          )}
          <DialogCommit>
            {(inHead) => urlStep ? (
              <Button type="submit" form={urlFormId} size={inHead ? "md" : "lg"} variant="primary" loading={checking} disabled={!endpointUrl.trim()} data-testid="apps-add-service-check">
                {formatMessage({ id: "apps.addService.checkUrl" })}
              </Button>
            ) : desktopHandoff ? (
              <McpOAuthOpenInBrowserButton onOpen={desktopHandoff.open} size={inHead ? "md" : "lg"} data-testid="apps-add-service-open-browser" />
            ) : (
              <Button
                type="button"
                size={inHead ? "md" : "lg"}
                variant="primary"
                loading={adding && !waiting}
                disabled={busy || connected || !appName || signIn === null}
                onClick={handleSubmit}
                data-testid="apps-add-service-submit"
              >
                {submitLabel}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
