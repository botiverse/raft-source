import { useCallback, useEffect, useId, useMemo } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  FormSection,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowTitle,
  Switch,
  helperText,
} from "@botiverse/raft-ui";
import { ListRowSkeleton } from "@botiverse/raft-ui/wip";
import { useLinkPreviewViewer } from "../../../components/settings/useLinkPreviewViewer";
import { ImmediateSaveStatus } from "../../../components/settings/ImmediateSetting";
import { useLinkPreviewSwitch } from "../../../components/settings/useLinkPreviewSwitch";
import { ConnectedAppLogo } from "../../../components/settings/ConnectedAppLogo";
import { linkPreviewChoiceRows, useLinkPreviewChoicesStore } from "../../../store/linkPreviewChoicesStore";
import type { LinkPreviewChoice, LinkPreviewChoices } from "../../../store/linkPreviewChoicesStore";

/** Every App the viewer answered for, allowed or not, by name: a switch doesn't move its row. */
function switchRows(choices: LinkPreviewChoices): LinkPreviewChoice[] {
  const { allowed, declined } = linkPreviewChoiceRows(choices);
  return [...allowed, ...declined].sort((a, b) => a.app.name.localeCompare(b.app.name) || a.app.id.localeCompare(b.app.id));
}

/** One App's link previews for the viewer: its switch (useLinkPreviewSwitch) and what it does now. */
function LinkPreviewSwitchRow({ choice, viewerKey }: { choice: LinkPreviewChoice; viewerKey: string }) {
  const { formatMessage } = useIntl();
  const idPrefix = useId();
  const { app } = choice;
  const { checked, saving, feedback, onCheckedChange: handleCheckedChange } = useLinkPreviewSwitch(choice, viewerKey);

  return (
    <ListRow variant="plain" interactive={false} data-link-preview-app={app.id} data-testid="link-preview-switch-row">
      {/* The list row's logo, as the accounts above it have (the first-view prompt's is smaller). */}
      <span aria-hidden="true" className="flex shrink-0" data-link-preview-app-logo="">
        <ConnectedAppLogo name={app.name} logoUrl={app.icon} seed={app.id} size="sm" />
      </span>
      <ListRowBody>
        <ListRowTitle>{app.name}</ListRowTitle>
        <ListRowDescription id={`${idPrefix}-description`} wrap>
          {formatMessage({ id: checked ? "settings.appAuthorizations.linkPreviews.on" : "settings.appAuthorizations.linkPreviews.off" }, { app: app.name })}
        </ListRowDescription>
        <ImmediateSaveStatus id={`${idPrefix}-status`} feedback={feedback} testId={`link-preview-switch-status-${app.id}`} />
      </ListRowBody>
      <Switch
        checked={checked}
        disabled={saving}
        onCheckedChange={handleCheckedChange}
        aria-label={formatMessage({ id: "settings.appAuthorizations.linkPreviews.switchLabel" }, { app: app.name })}
        aria-describedby={`${idPrefix}-description ${idPrefix}-status`}
        data-testid={`link-preview-switch-${app.id}`}
      />
    </ListRow>
  );
}

/**
 * Settings › App authorizations › Link previews (App detail v6): the viewer's own link previews on
 * this Server, one switch per App. Only theirs: no one else, admins included, sees or changes them.
 * It lists the Apps the viewer answered the first-view prompt for (`GET
 * /integrations/link-preview-consents`, the list an installed App's details read too); the one
 * place to see and change them all (Settings › Applications' row went, #wg-apps-ux:#32). An App whose link they haven't seen yet isn't there, the
 * server has no list of those. Read on every visit; a list from an earlier one stays up meanwhile.
 * `afterAccounts`: the accounts' sections are above it, so a hairline parts it from them, as
 * consecutive FormSections are parted (it isn't their sibling, so FormSection can't tell).
 */
export function LinkPreviewSwitches({ afterAccounts = false }: { afterAccounts?: boolean }) {
  const { formatMessage } = useIntl();
  const { viewerKey, known } = useLinkPreviewViewer();
  const load = useLinkPreviewChoicesStore((s) => s.byViewer[viewerKey]);
  const rows = useMemo(() => (load?.kind === "ready" ? switchRows(load.choices) : null), [load]);

  useEffect(() => {
    if (!known) return;
    const store = useLinkPreviewChoicesStore.getState();
    void store.read(viewerKey, { quiet: store.byViewer[viewerKey]?.kind === "ready" });
  }, [known, viewerKey]);
  const retry = useCallback(() => void useLinkPreviewChoicesStore.getState().read(viewerKey), [viewerKey]);

  let body;
  if (load?.kind === "failed") {
    body = (
      <ListRowGroup>
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowDescription wrap role="alert">{formatMessage({ id: "settings.linkPreviews.loadFailed" })}</ListRowDescription>
          </ListRowBody>
          <Button variant="default" onClick={retry}>{formatMessage({ id: "settings.linkPreviews.retry" })}</Button>
        </ListRow>
      </ListRowGroup>
    );
  } else if (!rows) {
    body = (
      <ListRowGroup aria-busy="true" data-testid="link-preview-switches-loading">
        <ListRowSkeleton variant="plain" leading description />
        <ListRowSkeleton variant="plain" leading description />
      </ListRowGroup>
    );
  } else if (rows.length === 0) {
    body = (
      <ListRowGroup data-testid="link-preview-switches-empty">
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowDescription wrap>{formatMessage({ id: "settings.linkPreviews.emptyTitle" })}</ListRowDescription>
          </ListRowBody>
        </ListRow>
      </ListRowGroup>
    );
  } else {
    body = (
      <ListRowGroup>
        {rows.map((choice) => <LinkPreviewSwitchRow key={choice.app.id} choice={choice} viewerKey={viewerKey} />)}
      </ListRowGroup>
    );
  }

  return (
    <FormSection
      id="link-previews"
      className={afterAccounts ? "border-t border-line-hairline" : undefined}
      title={formatMessage({ id: "settings.linkPreviews.title" })}
      description={helperText(formatMessage({ id: "settings.appAuthorizations.linkPreviews.description" }), { why: "consequence", about: "link previews" })}
      data-testid="link-previews"
    >
      {body}
    </FormSection>
  );
}
