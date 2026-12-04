import { useIntl } from "react-intl";
import { PanelsTopLeft } from "lucide-react";
import { PanelAction } from "@botiverse/raft-ui";
import Tooltip from "../../components/ui/Tooltip";

/**
 * Header action inside an object window (`chat`, `thread`, etc.) that returns
 * focus to the main window on that object.
 */
export function ObjectWindowOpenInMainAction({ onClick, testId }: {
  onClick: () => void;
  testId: string;
}) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: "objectWindow.openInMain" });
  return (
    <Tooltip content={label}>
      <PanelAction
        onClick={onClick}
        aria-label={label}
        data-testid={testId}
      >
        <PanelsTopLeft />
      </PanelAction>
    </Tooltip>
  );
}
