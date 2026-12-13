import { useCallback, useMemo, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { Upload } from "lucide-react";
import { AppRailItem, AppRailItemIcon, Button, helperText } from "@botiverse/raft-ui";
import type { RailPlaceApp } from "@botiverse/raft-shared";
import api from "../../api/client";
import FormField from "../../components/ui/FormField";
import { RailAppIcon } from "../../components/layout/RailAppPlace";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";

/** What the server's refusals say, by code, in the reader's language (#proj-apps:#152; Kirby). */
const REFUSAL_MESSAGE_ID = {
  APP_MONOCHROME_ICON_NOT_TRANSPARENT: "settings.connectedApps.navIconNotTransparent",
  APP_MONOCHROME_ICON_BAD_FORMAT: "settings.connectedApps.navIconBadFormat",
} as const;

function refusalMessageId(code: unknown): (typeof REFUSAL_MESSAGE_ID)[keyof typeof REFUSAL_MESSAGE_ID] | null {
  return typeof code === "string" && code in REFUSAL_MESSAGE_ID ? REFUSAL_MESSAGE_ID[code as keyof typeof REFUSAL_MESSAGE_ID] : null;
}

/**
 * An ordinary App's navigation bar icon (its monochrome icon; #proj-apps:#152), under its Logo in the App's profile:
 * upload and remove as the Logo slot does, and a preview of what Raft draws from it on a light and a dark rail item
 * (raft-design app-rail, "An App's monochrome icon"), not the uploaded file. Without one the preview shows the logo,
 * which is what the navigation bar shows then. Before the App exists there is nothing to upload to: the hint says so.
 */
export function AppNavigationBarIconField({ client, name, onUpdated }: {
  /** The saved App; null while it is being created. */
  client: OAuthClientRecord | null;
  /** Its name as the form has it now (the preview's initials until an icon loads). */
  name: string;
  onUpdated: (client: OAuthClientRecord) => void;
}) {
  const { formatMessage } = useIntl();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const iconUrl = client?.monochromeIconUrl ?? null;
  const clientRowId = client?.id ?? null;

  const pick = useCallback(() => inputRef.current?.click(), []);
  const upload = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!clientRowId || !file) return;
    setBusy(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append("icon", file);
      const { data } = await api.post(`/integrations/clients/${clientRowId}/monochrome-icon`, formData);
      onUpdated(data);
    } catch (err) {
      const body = (err as { response?: { data?: { code?: unknown; error?: unknown } } }).response?.data;
      const id = refusalMessageId(body?.code);
      setError(id ? formatMessage({ id }) : typeof body?.error === "string" && body.error ? body.error : formatMessage({ id: "settings.connectedApps.navIconUploadFailed" }));
    } finally {
      setBusy(false);
    }
  }, [clientRowId, formatMessage, onUpdated]);
  const remove = useCallback(async () => {
    if (!clientRowId) return;
    setBusy(true);
    setError(null);
    try {
      const { data } = await api.delete(`/integrations/clients/${clientRowId}/monochrome-icon`);
      onUpdated(data);
    } catch (err) {
      const body = (err as { response?: { data?: { error?: unknown } } }).response?.data;
      setError(typeof body?.error === "string" && body.error ? body.error : formatMessage({ id: "settings.connectedApps.navIconRemoveFailed" }));
    } finally {
      setBusy(false);
    }
  }, [clientRowId, formatMessage, onUpdated]);

  const clientName = client?.name ?? "";
  const logoUrl = client?.logoUrl ?? null;
  const homepageUrl = client?.homepageUrl ?? "";
  const previewApp = useMemo<RailPlaceApp | null>(() => (clientRowId
    ? { clientId: clientRowId, name: name || clientName, iconUrl: logoUrl, monochromeIconUrl: iconUrl, homepageUrl }
    : null), [clientName, clientRowId, homepageUrl, iconUrl, logoUrl, name]);

  return (
    <FormField
      label={formatMessage({ id: "settings.connectedApps.navIconLabel" })}
      hint={client
        ? helperText(formatMessage({ id: "settings.connectedApps.navIconHint" }), { why: "consequence", about: "navigation bar icon" })
        // Before the App exists, which is when there is no upload yet: how to get one (HelperText step 1).
        : helperText(formatMessage({ id: "settings.connectedApps.navIconHintNew" }), { why: "recovery", about: "navigation bar icon" })}
      error={error ? <span data-testid="app-nav-icon-error">{error}</span> : undefined}
    >
      {client && previewApp ? (
        <div className="flex flex-wrap items-center gap-4" data-testid="app-nav-icon-field">
          <div className="flex gap-2" data-testid="app-nav-icon-preview">
            <NavigationBarPreview mode="light" app={previewApp} />
            <NavigationBarPreview mode="dark" app={previewApp} />
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/webp,image/svg+xml"
              className="hidden"
              onChange={upload}
              data-testid="app-nav-icon-input"
            />
            <Button type="button" onClick={pick} disabled={busy} size="md" data-testid="app-nav-icon-upload">
              <Upload size={16} />
              {formatMessage({ id: busy ? "settings.connectedApps.uploading" : iconUrl ? "settings.connectedApps.change" : "settings.connectedApps.upload" })}
            </Button>
            {iconUrl ? (
              <Button type="button" variant="ghost" onClick={remove} disabled={busy} size="md" data-testid="app-nav-icon-remove">
                {formatMessage({ id: "settings.connectedApps.navIconRemove" })}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </FormField>
  );
}

/**
 * One rail item as the navigation bar draws the App in `mode` (`.light` / `.dark` makes the box render that mode
 * whatever the page is in, as the theme previews do): the rail's frame, the item and the App's icon on it. A picture,
 * not a control: inert and hidden from assistive technology, which the hint already tells what Raft does with it.
 */
function NavigationBarPreview({ mode, app }: { mode: "light" | "dark"; app: RailPlaceApp }) {
  return (
    <div className={`${mode} rounded-control border border-line-seam bg-layer-frame p-2`} aria-hidden="true" inert data-testid={`app-nav-icon-preview-${mode}`}>
      <AppRailItem nativeButton={false} render={<span />} tabIndex={-1}>
        <AppRailItemIcon>
          <RailAppIcon app={app} />
        </AppRailItemIcon>
      </AppRailItem>
    </div>
  );
}
