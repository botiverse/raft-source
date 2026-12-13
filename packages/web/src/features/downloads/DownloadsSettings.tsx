// Settings › Appearance › Downloads (#triage:#786), Raft Desktop only (raftDesktop.downloads.settings): where in-app
// downloads go and whether each one asks, as Slack's Downloads settings. Each applies at once (DS Forms and settings:
// a setting that stands alone). The folder is shown as main says it is; Change… opens main's own folder picker (the
// page never names a folder), and a chosen folder has Use Downloads folder beside it to go back. A chosen folder that
// is gone (an unplugged drive) says so: downloads go to Downloads meanwhile.
import { useCallback, useEffect, useId, useState } from "react";
import { useIntl } from "react-intl";
import { Download } from "lucide-react";
import { Button, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowSubtitle, ListRowTitle, Switch } from "@botiverse/raft-ui";
import type { DesktopDownloadSettings, DesktopDownloadSettingsBridge } from "@botiverse/raft-shared";
import SectionHeader from "../../components/ui/SectionHeader";
import { downloadSettingsBridge } from "./downloadsPanelStore";

export function DownloadsSettings() {
  const bridge = downloadSettingsBridge();
  if (!bridge) return null;
  return <DownloadsSettingsRows bridge={bridge} />;
}

function DownloadsSettingsRows({ bridge }: { bridge: DesktopDownloadSettingsBridge }) {
  const { formatMessage } = useIntl();
  const idPrefix = useId();
  const [settings, setSettings] = useState<DesktopDownloadSettings | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void bridge.get().then((next) => { if (live) setSettings(next); }, () => {});
    return () => { live = false; };
  }, [bridge]);
  const apply = useCallback((pending: Promise<DesktopDownloadSettings>) => {
    setBusy(true);
    void pending.then(setSettings, () => {}).finally(() => setBusy(false));
  }, []);
  const choose = useCallback(() => apply(bridge.chooseFolder()), [apply, bridge]);
  const reset = useCallback(() => apply(bridge.resetFolder()), [apply, bridge]);
  const setAsk = useCallback((ask: boolean) => apply(bridge.setAsk(ask)), [apply, bridge]);

  return (
    <section className="mt-6" data-testid="downloads-settings">
      <SectionHeader className="mb-3" icon={<Download size={16} />} label={formatMessage({ id: "settings.downloads.section" })} />
      <ListRowGroup className="@container">
        <ListRow variant="plain" interactive={false} className="@max-lg:flex-wrap">
          <ListRowBody>
            <ListRowTitle id={`${idPrefix}-folder`}>{formatMessage({ id: "settings.downloads.folderTitle" })}</ListRowTitle>
            <ListRowSubtitle id={`${idPrefix}-path`} title={settings?.folder} data-testid="downloads-settings-folder">{settings?.folder ?? null}</ListRowSubtitle>
            {settings?.unavailable ? (
              <ListRowDescription id={`${idPrefix}-unavailable`} wrap data-testid="downloads-settings-unavailable">
                {formatMessage({ id: "settings.downloads.unavailable" })}
              </ListRowDescription>
            ) : null}
          </ListRowBody>
          <div className="flex shrink-0 items-center gap-2 @max-lg:basis-full">
            {settings && !settings.isDefault ? (
              <Button variant="ghost" size="md" onClick={reset} disabled={busy} data-testid="downloads-settings-reset">
                {formatMessage({ id: "settings.downloads.useDefault" })}
              </Button>
            ) : null}
            <Button variant="outline" size="md" onClick={choose} disabled={busy || !settings} aria-describedby={settings?.unavailable ? `${idPrefix}-path ${idPrefix}-unavailable` : `${idPrefix}-path`} data-testid="downloads-settings-change">
              {formatMessage({ id: "settings.downloads.change" })}
            </Button>
          </div>
        </ListRow>
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowTitle id={`${idPrefix}-ask`}>{formatMessage({ id: "settings.downloads.askTitle" })}</ListRowTitle>
          </ListRowBody>
          <Switch
            checked={settings?.ask === true}
            disabled={busy || !settings}
            onCheckedChange={setAsk}
            aria-labelledby={`${idPrefix}-ask`}
            data-testid="downloads-settings-ask"
          />
        </ListRow>
      </ListRowGroup>
    </section>
  );
}
