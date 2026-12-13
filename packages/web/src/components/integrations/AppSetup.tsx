import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { Badge, Button, Card, Checkbox, Input, Status, helperText } from "@botiverse/raft-ui";
import { normalizeAppSetupUrl } from "@botiverse/raft-shared";
import type { AppSetupState } from "@botiverse/raft-shared";
import LeavingRaftMark, { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import Banner from "../ui/Banner";
import api from "../../api/client";
import FormField from "../ui/FormField";
import { useStatusRecheck } from "../../hooks/useStatusRecheck";

export function AppSetupFields({ required, url, description, onRequiredChange, onUrlChange, onDescriptionChange }: {
  required: boolean; url: string; description: string;
  onRequiredChange: (value: boolean) => void;
  onUrlChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onDescriptionChange: (event: ChangeEvent<HTMLInputElement>) => void;
}) {
  const { formatMessage } = useIntl();
  return <div className="stack-y-3">
    {/* A yes/no saved with the form is a checkbox (a switch acts at once). */}
    <label className="flex items-start gap-3">
      <Checkbox checked={required} onCheckedChange={onRequiredChange} />
      <span className="text-subhead font-semibold text-foreground">{formatMessage({ id: "appSetup.requiresConfiguration" })}</span>
    </label>
    {required ? <>
      <FormField label={formatMessage({ id: "appSetup.urlLabel" })} htmlFor="app-setup-url">
        <Input id="app-setup-url" type="url" value={url} onChange={onUrlChange} maxLength={2000} required />
      </FormField>
      <FormField label={formatMessage({ id: "appSetup.descriptionLabel" })} htmlFor="app-setup-description" optional>
        <Input id="app-setup-description" value={description} onChange={onDescriptionChange} maxLength={500} />
      </FormField>
    </> : null}
  </div>;
}

/** Publisher-authored text is rendered as text; it is not a permission grant. */
export function AppSetupRequirement({ url, description }: { url?: string | null; description?: string | null }) {
  const { formatMessage } = useIntl();
  if (!url) return null;
  let domain: string;
  try { domain = new URL(normalizeAppSetupUrl(url)!).host; } catch { return null; }
  return <Card className="stack-y-2 p-3" data-testid="app-setup-requirement">
    <Badge appearance="soft" variant="warning"><Status variant="warning" aria-hidden="true" />{formatMessage({ id: "appSetup.requiredAfterInstall" })}</Badge>
    <p className="text-callout text-foreground-muted">{formatMessage({ id: "appSetup.beforeInstall" }, { domain })}</p>
    {description ? <p className="break-words text-callout text-foreground">{description}</p> : null}
  </Card>;
}

/**
 * Per-installation state. Returning from the App only refreshes; it never writes completion.
 * `presentation="banner"` (an installed App's detail, App detail v6): only while setup is
 * pending (or its state can't be read), one warning banner, "Finish setup at {domain}." with
 * the publisher's instructions and a link there; nothing once it is set up (the detail's head
 * links the App's site). The card (Marketplace detail, invite page) shows every state.
 */
export function AppSetupPanel({ clientId, serverId, presentation = "card" }: { clientId: string; serverId: string; presentation?: "card" | "banner" }) {
  return <AppSetupSnapshot key={`${clientId}:${serverId}`} clientId={clientId} serverId={serverId} presentation={presentation} />;
}

function AppSetupSnapshot({ clientId, serverId, presentation }: { clientId: string; serverId: string; presentation: "card" | "banner" }) {
  const { formatMessage } = useIntl();
  const [result, setResult] = useState<{ data: AppSetupState & { canConfigure: boolean }; error: false } | { data: null; error: true } | null>(null);
  const state = result?.data ?? null;
  const error = result?.error ?? false;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async (manual: boolean) => {
    try {
      // A timeout so a hung request can't hold up later checks.
      const { data } = await api.get<AppSetupState & { canConfigure: boolean }>(`/integrations/clients/${clientId}/setup`, { headers: { "X-Server-Id": serverId }, timeout: 15_000 });
      if (!["not_required", "pending", "complete"].includes(data.status) || typeof data.canConfigure !== "boolean"
        || (data.description !== null && typeof data.description !== "string")
        || !Number.isSafeInteger(data.revision) || data.revision < 1
        || (data.completedAt !== null && typeof data.completedAt !== "string")
        || (data.canConfigure && data.status !== "not_required" && !data.url)) throw new Error("invalid setup state");
      const url = data.url ? normalizeAppSetupUrl(data.url) : null;
      if (mounted.current) setResult({ data: { status: data.status, description: data.description, revision: data.revision, completedAt: data.completedAt, canConfigure: data.canConfigure, url }, error: false });
    } catch {
      if (!mounted.current) return;
      // A failed automatic check keeps what is shown; only a first load or a
      // press of Retry / Check again reports the failure.
      setResult((current) => (manual || !current?.data ? { data: null, error: true } : current));
    }
  }, [clientId, serverId]);
  // Setup finishes on the App's site: check when the person comes back, and
  // every 10 s while it is still pending and the page is visible.
  const { checking, recheck } = useStatusRecheck({ check: load, waiting: state?.status === "pending", intervalMs: 10_000, initial: true });
  if (state?.status === "not_required") return null;
  if (presentation === "banner") return <AppSetupBanner state={state} error={error} checking={checking} onRecheck={recheck} />;
  const actionLabel = formatMessage({ id: state?.status === "complete" ? "appSetup.manage" : "appSetup.continue" });
  return <Card className="stack-y-3 p-4" data-testid="app-installation-setup">
    <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "appSetup.title" })}</div>
    {error ? <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-footnote font-semibold text-warning-strong">{formatMessage({ id: "appSetup.loadFailed" })}</p>
        <Button size="compact" variant="outline" loading={checking} loadingLabel={formatMessage({ id: "statusLine.checking" })} onClick={recheck}>{formatMessage({ id: "statusLine.retry" })}</Button>
      </div>
      : !state ? <p className="text-callout text-foreground-muted">{formatMessage({ id: "common.loadingLabel" })}</p>
      : <>
        <div className="flex flex-wrap items-center gap-2">
          <Badge aria-live="polite" appearance="soft" variant={state.status === "complete" ? "success" : "warning"}>
            <Status variant={state.status === "complete" ? "success" : "warning"} aria-hidden="true" />
            {formatMessage({ id: state.status === "complete" ? "appSetup.complete" : "appSetup.pending" })}
          </Badge>
          {state.status === "pending"
            ? <Button size="compact" variant="outline" loading={checking} loadingLabel={formatMessage({ id: "statusLine.checking" })} onClick={recheck}>{formatMessage({ id: "statusLine.recheck" })}</Button>
            : null}
        </div>
        {state.description ? <p className="break-words text-callout text-foreground">{state.description}</p> : null}
        {state.canConfigure && state.url ? <div className="stack-y-2">
          <Button size="md" render={<a href={state.url} target="_blank" rel="noopener noreferrer" aria-label={opensInNewTabAriaLabel(formatMessage, actionLabel)} />} nativeButton={false} role="link">
            {actionLabel}
            <LeavingRaftMark data-icon="inline-end" />
          </Button>
          <p className="break-words text-caption text-foreground-hint">{formatMessage({ id: "appSetup.opensAt" }, { domain: new URL(state.url).host })}</p>
        </div> : <p className="text-callout text-foreground-muted">{formatMessage({ id: state.status === "complete" ? "appSetup.adminManage" : "appSetup.adminRequired" })}</p>}
      </>}
  </Card>;
}

function AppSetupBanner({ state, error, checking, onRecheck }: {
  state: (AppSetupState & { canConfigure: boolean }) | null;
  error: boolean;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { formatMessage } = useIntl();
  if (error) {
    return (
      <Banner
        intent="warning"
        density="sm"
        withIcon
        data-testid="app-installation-setup"
        data-setup-status="error"
        actions={<Button size="sm" variant="outline" loading={checking} loadingLabel={formatMessage({ id: "statusLine.checking" })} onClick={onRecheck}>{formatMessage({ id: "statusLine.retry" })}</Button>}
      >
        {helperText(formatMessage({ id: "appSetup.loadFailed" }), { why: "recovery", about: "app setup" })}
      </Banner>
    );
  }
  // Loading says nothing (the detail is already open); set up, nothing is left to do here.
  if (!state || state.status !== "pending") return null;
  let domain: string | null = null;
  try { domain = state.url ? new URL(state.url).host : null; } catch { domain = null; }
  // The publisher's own words on what to set up (text, not a grant); someone who can't configure is told who can,
  // on a line of its own (two sentences from two sources are never joined into one string).
  const adminRequired = state.canConfigure ? null : formatMessage({ id: "appSetup.adminRequired" });
  const goTo = domain ? formatMessage({ id: "appSetup.goTo" }, { domain }) : formatMessage({ id: "appSetup.continue" });
  return (
    <Banner
      intent="warning"
      density="sm"
      withIcon
      live={false}
      data-testid="app-installation-setup"
      data-setup-status="pending"
      title={domain ? formatMessage({ id: "appSetup.bannerTitle" }, { domain }) : formatMessage({ id: "appSetup.pending" })}
      actions={state.canConfigure && state.url ? (
        <Button size="sm" variant="outline" render={<a href={state.url} target="_blank" rel="noopener noreferrer" aria-label={opensInNewTabAriaLabel(formatMessage, goTo)} />} nativeButton={false} role="link">
          {goTo}
          <LeavingRaftMark data-icon="inline-end" />
        </Button>
      ) : undefined}
    >
      {state.description || adminRequired ? helperText(
        <>
          {state.description ? <span className="block" data-testid="app-setup-description">{state.description}</span> : null}
          {adminRequired ? <span className="block" data-testid="app-setup-admin-required">{adminRequired}</span> : null}
        </>,
        { why: "consequence", about: "app setup" },
      ) : null}
    </Banner>
  );
}
