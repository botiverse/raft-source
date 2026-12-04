import { RadioGroup, RadioGroupItem, Text, helperText } from "@botiverse/raft-ui";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import { useId } from "react";
import { useIntl } from "react-intl";
import type { MessageId } from "../../i18n/messages";

const OPTIONS: ReadonlyArray<{ value: AppAgentAccessMode; label: MessageId; description: MessageId }> = [
  { value: "all", label: "apps.detail.access.mode.all", description: "apps.addDialog.access.all.description" },
  { value: "selected", label: "apps.detail.access.mode.selected", description: "apps.addDialog.access.selected.description" },
];

/**
 * "Who can use it" in a Raft App's install confirmation (#proj-apps:#102, design 6): All agents or
 * Selected agents, sent with Add, so a RadioGroup (DS: a choice submitted with a form; the detail's
 * range applies at once, so it is a SegmentedControl there). Preselected as the App suggests
 * (`agentAccessDefault`), and saying so when it suggests Selected agents. Only the range: the
 * agents are turned on in the App's details after it is added.
 */
export function InstallAgentAccessChoice({
  appName,
  value,
  suggested,
  disabled,
  onChange,
}: {
  appName: string;
  value: AppAgentAccessMode;
  suggested: AppAgentAccessMode;
  disabled: boolean;
  onChange: (value: AppAgentAccessMode) => void;
}) {
  const { formatMessage } = useIntl();
  const labelId = useId();
  return (
    <div className="stack-y-2" data-testid="apps-install-agent-access">
      <div id={labelId} className="text-footnote font-semibold text-foreground">{formatMessage({ id: "apps.detail.usage.title" })}</div>
      <RadioGroup<AppAgentAccessMode> value={value} onValueChange={onChange} aria-labelledby={labelId} disabled={disabled} className="gap-1">
        {OPTIONS.map((option) => (
          <label key={option.value} className="flex min-h-11 items-start gap-2 py-1">
            <RadioGroupItem value={option.value} className="shrink-0" data-testid={`apps-install-agent-access-${option.value}`} />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-subhead font-semibold text-foreground">{formatMessage({ id: option.label })}</span>
              <Text.Sans size="small" variant="muted" render={<span />}>{helperText(formatMessage({ id: option.description }), { why: "audience", about: "app agent access" })}</Text.Sans>
            </span>
          </label>
        ))}
      </RadioGroup>
      {suggested === "selected" ? (
        <Text.Sans size="small" variant="muted" data-testid="apps-install-agent-access-suggests">
          {helperText(formatMessage({ id: "apps.addDialog.access.suggests" }, { app: appName }), { why: "audience", about: "app agent access" })}
        </Text.Sans>
      ) : null}
    </div>
  );
}
