import { useIntl } from "react-intl";
import { Maximize2 } from "lucide-react";
import { ComposerIconButton } from "@botiverse/raft-ui";
import Tooltip from "../../components/ui/Tooltip";
import { preventToolbarButtonPointerDownBlur } from "./composerPointerHandlers";

/**
 * The toolbar's Expand, last before Send (#triage:#615). No shortcut. Once
 * expanded, Collapse is at the top of the box (ComposerFormatBar, #triage:#629).
 */
export function ComposerExpandButton({ onExpand }: { onExpand: () => void }) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: "message.composer.expand" });
  return (
    <Tooltip content={label}>
      <ComposerIconButton
        onPointerDown={preventToolbarButtonPointerDownBlur}
        onClick={onExpand}
        data-slot="button"
        data-testid="composer-expand-toggle"
        aria-label={label}
      >
        <Maximize2 size={18} />
      </ComposerIconButton>
    </Tooltip>
  );
}
