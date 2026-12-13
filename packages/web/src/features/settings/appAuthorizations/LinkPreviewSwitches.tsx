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
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  Switch,
  Text,
  TextLink,
  helperText,
} from "@botiverse/raft-ui";
import { ListRowSkeleton, PopoverBody } from "@botiverse/raft-ui/wip";
import { useLinkPreviewViewer } from "../../../components/settings/useLinkPreviewViewer";
import { ImmediateSaveStatus } from "../../../components/settings/ImmediateSetting";
import { useLinkPreviewSwitch } from "../../../components/settings/useLinkPreviewSwitch";
import { ConnectedAppLogo } from "../../../components/settings/ConnectedAppLogo";
import { linkPreviewChoiceMoreSites, linkPreviewChoiceRows, linkPreviewChoiceSite, useLinkPreviewChoicesStore } from "../../../store/linkPreviewChoicesStore";
import type { LinkPreviewChoice, LinkPreviewChoices } from "../../../store/linkPreviewChoicesStore";

/** Every App the viewer answered for, allowed or not, by name: a switch doesn't move its row. */
function switchRows(choices: LinkPreviewChoices): LinkPreviewChoice[] {
  const { allowed, declined } = linkPreviewChoiceRows(choices);
  return [...allowed, ...declined].sort((a, b) => a.app.name.localeCompare(b.app.name) || a.app.id.localeCompare(b.app.id));
}

/**
 * Whose links the row is about: the host of the App's registration origin, and when the App registered more origins
 * (#proj-apps:#159) "and N more", a TextLink that opens every one of them in a popover. The answer covers all of
 * them, so a person sees each domain before trusting it (Tenny, #proj-apps:#159).
 */
function LinkPreviewSites({ choice }: { choice: LinkPreviewChoice }) {
  const { formatMessage } = useIntl();
  const site = linkPreviewChoiceSite(choice);
  const more = linkPreviewChoiceMoreSites(choice);
  if (!more.length) return site;
  const title = formatMessage({ id: "settings.connectedApps.linkPreviews.domain" }, { count: more.length + 1 });
  const trigger = (
    <Popover>
      <PopoverTrigger
        render={<TextLink variant="strong" data-testid={`link-preview-more-sites-${choice.app.id}`} />}
      >
        {formatMessage({ id: "settings.appAuthorizations.linkPreviews.moreSites" }, { count: more.length })}
      </PopoverTrigger>
      <PopoverContent className="w-[280px] max-w-[calc(100vw-2rem)]" data-testid={`link-preview-sites-${choice.app.id}`}>
        <PopoverHeader>
          <PopoverTitle>{title}</PopoverTitle>
        </PopoverHeader>
        <PopoverBody role="region" aria-label={title}>
          <ul className="stack-y-1">
            {[site, ...more].map((host) => (
              <li key={host}><Text.Mono size="code" render={<span />} className="break-all">{host}</Text.Mono></li>
            ))}
          </ul>
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
  return <>{formatMessage({ id: "settings.appAuthorizations.linkPreviews.siteAndMore" }, { site, more: trigger })}</>;
}

/**
 * One App's link previews for the viewer: its switch (useLinkPreviewSwitch) and what it does now,
 * naming the address its links are on (v6 19-accounts-panel: "hands.build 的链接展开成卡片").
 */
function LinkPreviewSwitchRow({ choice, viewerKey }: { choice: LinkPreviewChoice; viewerKey: string }) {
  const { formatMessage } = useIntl();
  const idPrefix = useId();
  const { app } = choice;
  const { checked, saving, feedback, onCheckedChange: handleCheckedChange } = useLinkPreviewSwitch(choice, viewerKey);

  return (
    <ListRow variant="plain" interactive={false} data-link-preview-app={app.id} data-testid="link-preview-switch-row">
      {/* The list row's logo, as the accounts below it have (the first-view prompt's is smaller). */}
      <span aria-hidden="true" className="flex shrink-0" data-link-preview-app-logo="">
        <ConnectedAppLogo name={app.name} logoUrl={app.icon} seed={app.id} size="sm" />
      </span>
      <ListRowBody>
        <ListRowTitle>{app.name}</ListRowTitle>
        <ListRowDescription id={`${idPrefix}-description`} wrap>
          {formatMessage({ id: checked ? "settings.appAuthorizations.linkPreviews.on" : "settings.appAuthorizations.linkPreviews.off" }, { site: <LinkPreviewSites choice={choice} /> })}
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
 * The page's first section: the accounts below it draw the hairline between them (AppAuthorizationsTab).
 */
export function LinkPreviewSwitches() {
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
      title={formatMessage({ id: "settings.linkPreviews.title" })}
      description={helperText(formatMessage({ id: "settings.appAuthorizations.linkPreviews.description" }), { why: "consequence", about: "link previews" })}
      data-testid="link-previews"
    >
      {body}
    </FormSection>
  );
}
