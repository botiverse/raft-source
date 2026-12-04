import { Button } from "@botiverse/raft-ui";
import { Check, Copy } from "lucide-react";
import { useIntl } from "react-intl";
import SectionEyebrow from "../../components/ui/SectionEyebrow";
import Tooltip from "../../components/ui/Tooltip";

/**
 * An App's new client secret, shown once (after registering the App or
 * making a new secret), with Copy. The editor's notice, the page under it
 * once the editor closes, and an App built here's Login and permissions tab.
 */
export function ClientSecretReveal({ secret, copied, onCopy }: { secret: string; copied: boolean; onCopy: () => void }) {
  const { formatMessage } = useIntl();
  const copyLabel = formatMessage({ id: copied ? "settings.connectedApps.copiedSecret" : "settings.connectedApps.copySecret" });
  return (
    <div className="stack-y-2 rounded-container bg-success-soft p-3">
      <SectionEyebrow as="div">{formatMessage({ id: "settings.connectedApps.clientSecret" })}</SectionEyebrow>
      <div className="text-callout text-foreground">{formatMessage({ id: "settings.connectedApps.secretOnce" })}</div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 break-all rounded-control border border-line-hairline bg-layer-card px-2.5 py-1.5 font-mono text-mono-meta text-foreground">{secret}</div>
        <Tooltip content={copyLabel}>
          <Button
            variant="outline" size="icon-md"
            type="button"
            onClick={onCopy}
            className="shrink-0"
            data-testid="connected-app-secret-copy-button"
            data-slot="button"
            aria-live="polite"
            aria-label={copyLabel}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}
