// The notification level picker (design §4.3, contract §1.1), as in Slack: a
// server's default level lives in Settings › Notifications; a channel can
// override it (Default / All new messages / Mentions) from its ⋯ sheet and the
// sidebar menu. Threads have no level, only Follow / Unfollow; DMs only Mute. Every write goes
// through PUT /api/notification-levels (useNotificationSettingsStore.setLevel);
// what `default` inherits is computed with the shared resolver, so the label
// says exactly what the server's policy will apply.

import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@botiverse/raft-ui";
import { NotificationLevelSubmenu } from "./NotificationLevelSubmenu";
import {
  NOTIFICATION_LEVEL_LABEL_ID,
  isNotificationLevelChoice,
  levelIcon,
  useNotificationLevelModel,
} from "./notificationLevelModel";
import type {
  NotificationLevelChoice,
  NotificationLevelModel,
  NotificationLevelOption,
  NotificationLevelTarget,
  NotificationMuteControl,
} from "./notificationLevelModel";

export {
  NOTIFICATION_LEVEL_LABEL_ID,
  NotificationLevelSubmenu,
  isNotificationLevelChoice,
  levelIcon,
  useNotificationLevelModel,
};
export type {
  NotificationLevelChoice,
  NotificationLevelModel,
  NotificationLevelOption,
  NotificationLevelTarget,
  NotificationMuteControl,
};

// ---------------------------------------------------------------------------
// Select (settings rows, the channel ⋯ sheet)
// ---------------------------------------------------------------------------

export function NotificationLevelSelect({
  target,
  className = "@max-lg:w-full @max-lg:max-w-sm",
  fit = true,
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  testId,
}: {
  target: NotificationLevelTarget;
  className?: string;
  /**
   * raft-ui's `SelectTrigger fit`: as wide as the longest level. The defaults are a select at a settings
   * row's end, under the row's text while its `@container` group is narrow. What Mute means goes in the
   * row's text (DS Forms, "A setting's row"), so the select shows no note of its own.
   */
  fit?: boolean;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  testId?: string;
}) {
  const model = useNotificationLevelModel(target);
  const [busy, setBusy] = useState(false);
  const handleChange = useCallback((next: unknown) => {
    if (!isNotificationLevelChoice(next) || next === model.value) return;
    setBusy(true);
    void model.set(next).finally(() => setBusy(false));
  }, [model]);
  return (
    <Select value={model.value} onValueChange={handleChange} disabled={disabled || busy} items={model.options}>
      <SelectTrigger fit={fit} className={className} aria-label={ariaLabel} aria-labelledby={ariaLabelledBy} data-testid={testId}>
        <SelectValue />
        <SelectIcon />
      </SelectTrigger>
      <SelectContent>
        <SelectList>
          {model.options.map((option) => (
            <SelectItem key={option.value} value={option.value} data-testid={testId ? `${testId}-${option.value}` : undefined}>
              <SelectItemText>{option.label}</SelectItemText>
              <SelectItemIndicator />
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

/** A labelled settings row control: title + the select. */
export function NotificationLevelRow({
  title,
  description,
  target,
  testId,
  trailing,
}: {
  title: ReactNode;
  description?: ReactNode;
  target: NotificationLevelTarget;
  testId?: string;
  trailing?: ReactNode;
}) {
  const labelId = useMemo(() => `notification-level-${target.scope}-${target.scope === "server" ? target.serverId : target.channelId}`, [target]);
  return (
    <div className="stack-y-2 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div id={labelId} className="text-subhead font-semibold text-foreground">{title}</div>
          {description && <div className="mt-0.5 text-footnote text-foreground-muted">{description}</div>}
        </div>
        {trailing}
      </div>
      <NotificationLevelSelect target={target} aria-labelledby={labelId} testId={testId} />
    </div>
  );
}
