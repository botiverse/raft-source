import { useIntl } from "react-intl";
import { ArrowLeft } from "lucide-react";
import { Badge, Button, PanelHeader, PanelHeaderContent } from "@botiverse/raft-ui";
import { PageLoadingLine } from "@botiverse/raft-ui/wip";

import { SiteDomain } from "../../features/webPreview/SiteDomain";

/**
 * The head over an App's page in the main area while the page is on another origin than the App's (raft-design
 * navigation.md, rule 6; #1426, Jasper's design): Back to <App> at its start, which takes the page back to the App's
 * homepage, then, after a thin divider, the host the page is on (punycode for an IDN), with Not secure before it on
 * http, and the page loading line along its bottom edge while the page under it loads (#proj-workspace:#441, Kirby). No App icon, no sign-in, no address to edit. The domain outranks the App's
 * name: the button gives up its room first, and a domain too long for the head loses its START, so the end, which
 * says whose site it is, always shows. The full address is in its tooltip.
 */
export function RailAppOriginHead({ appName, url, loading, onBack }: { appName: string; url: string; loading: boolean; onBack: () => void }) {
  const { formatMessage } = useIntl();
  const { host, protocol } = new URL(url);
  return (
    <PanelHeader className="relative gap-2" data-testid="rail-app-origin-head">
      <Button variant="ghost" size="sm" className="-ml-2 min-w-9 shrink" onClick={onBack} data-testid="rail-app-origin-back">
        <ArrowLeft />
        <span className="min-w-0 truncate">{formatMessage({ id: "layout.railApp.backTo" }, { app: appName })}</span>
      </Button>
      <span aria-hidden className="h-4 w-px shrink-0 bg-line-seam" />
      <PanelHeaderContent className="min-w-0 max-w-[75%] flex-none flex-row items-center gap-2 pl-1 md:items-center" title={url} data-testid="rail-app-origin">
        {protocol === "http:" ? (
          <Badge appearance="soft" variant="warning" className="shrink-0" data-testid="rail-app-origin-not-secure">
            {formatMessage({ id: "webPreview.notSecure" })}
          </Badge>
        ) : null}
        <span className="min-w-0" data-testid="rail-app-origin-host">
          <SiteDomain host={host} className="text-callout font-bold text-foreground" />
        </span>
      </PanelHeaderContent>
      <PageLoadingLine loading={loading} data-testid="rail-app-origin-loading" />
    </PanelHeader>
  );
}
