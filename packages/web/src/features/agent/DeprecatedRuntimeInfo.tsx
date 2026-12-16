import { useId } from "react";
import { useIntl } from "react-intl";
import { Info } from "lucide-react";
import Tooltip from "../../components/ui/Tooltip";
import { deprecatedRuntimeWarningId } from "../../utils/runtimeCapabilityHint";
import { INFO_ICON_BUTTON_CLASS } from "./agentDetailClassNames";

/** A tap on a phone opens it (the ⓘ exists only to explain); module scope so the prop is stable. */
const OPEN_ON_TAP = { openOnTap: true } as const;

/**
 * The ⓘ beside a deprecated (not retired) runtime's chip on the agent profile:
 * the explanation (Pi (Legacy SDK): it still runs, and how to move off it)
 * shows on hover, keyboard focus or a tap, instead of an always-shown notice
 * under the runtime row (cindyz, #customer-support:#280). DS Tooltip with
 * `openOnTap`: a button that only explains. Screen readers don't read a
 * tooltip, so the same text is also an sr-only description the button points
 * at with aria-describedby.
 */
export function DeprecatedRuntimeInfo({ runtimeId, testId }: { runtimeId: string; testId?: string }) {
  const { formatMessage } = useIntl();
  const descriptionId = useId();
  const explanation = formatMessage({ id: deprecatedRuntimeWarningId(runtimeId) });
  return (
    <>
      <Tooltip content={explanation} triggerProps={OPEN_ON_TAP}>
        <button
          type="button"
          aria-label={formatMessage({ id: "agent.detail.deprecatedRuntimeInfo" })}
          aria-describedby={descriptionId}
          className={INFO_ICON_BUTTON_CLASS}
          data-testid={testId}
        >
          <Info size={14} aria-hidden="true" />
        </button>
      </Tooltip>
      <span id={descriptionId} className="sr-only">
        {explanation}
      </span>
    </>
  );
}
