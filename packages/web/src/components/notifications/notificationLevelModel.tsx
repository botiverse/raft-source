// The notification level model and helpers, split out of NotificationLevelMenu.tsx
// so sidebar context menus and components do not pull raft-ui Select into the
// startup bundle or mix component and hook exports.

import { useCallback, useEffect, useMemo } from "react";
import type { ReactElement } from "react";
import { useIntl } from "react-intl";
import { Bell, BellMinus, BellRing } from "lucide-react";
import { toast } from "@botiverse/raft-ui";
import {
  NOTIFICATION_LEVELS,
  inheritedNotificationLevel,
  resolveEffectiveLevel,
} from "@botiverse/raft-shared";
import type { NotificationLevel, NotificationLevelSetting } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import {
  useExplicitNotificationLevel,
  useNotificationSettingsStore,
  useServerNotificationLevel,
} from "../../store/notificationSettingsStore";

export const NOTIFICATION_LEVEL_LABEL_ID: Record<NotificationLevel, MessageId> = {
  all: "notifications.level.all",
  mentions: "notifications.level.mentions",
  none: "notifications.level.none",
};

/**
 * A channel's mute, shown as the picker's third choice (Slack): muting
 * silences the channel entirely, so it is one of the channel's levels to the
 * person, not a second switch.
 */
export interface NotificationMuteControl {
  muted: boolean;
  /** Resolves `false` when the change failed (the caller has already said so). */
  setMuted(next: boolean): Promise<boolean | void> | void;
}

export type NotificationLevelTarget =
  | { scope: "server"; serverId: string }
  | { scope: "channel"; serverId: string; channelId: string; mute?: NotificationMuteControl };

/** What a picker offers: a level, or (channels) Mute. */
export type NotificationLevelChoice = NotificationLevel | "mute";

export function isNotificationLevelChoice(value: unknown): value is NotificationLevelChoice {
  return value === "mute" || value === "all" || value === "mentions" || value === "none";
}

export interface NotificationLevelOption {
  value: NotificationLevelChoice;
  label: string;
}

export interface NotificationLevelModel {
  /**
   * The level the picker shows as chosen: a channel with nothing set shows the
   * server's level it inherits. There is no "Default" option (stdrc).
   */
  value: NotificationLevelChoice;
  /** What `default` inherits here (servers: their own level). */
  inherited: NotificationLevel;
  /** What applies: the most specific explicit setting; a muted channel pushes nothing. */
  effective: NotificationLevel;
  muted: boolean;
  options: NotificationLevelOption[];
  label(value: NotificationLevelSetting): string;
  set(choice: NotificationLevelChoice): Promise<boolean>;
}

/** Loads a server's explicit channel levels once, the first time a picker for it shows. */
function useEnsureServerLevels(serverId: string | null | undefined) {
  const loaded = useNotificationSettingsStore((s) => (serverId ? s.explicit[serverId]?.loaded === true : true));
  useEffect(() => {
    if (!serverId || loaded) return;
    void useNotificationSettingsStore.getState().loadServerLevels(serverId);
  }, [serverId, loaded]);
}

export function useNotificationLevelModel(target: NotificationLevelTarget): NotificationLevelModel {
  const { formatMessage } = useIntl();
  const serverId = target.serverId;
  useEnsureServerLevels(target.scope === "server" ? null : serverId);
  const serverLevel = useServerNotificationLevel(serverId);
  const channelSetting = useExplicitNotificationLevel(serverId, "channel", target.scope === "channel" ? target.channelId : null);
  const mute = target.scope === "channel" ? target.mute : undefined;
  const muted = mute?.muted === true;

  const inherited = target.scope === "server"
    ? serverLevel
    : inheritedNotificationLevel({ scope: "channel", server: serverLevel, channel: channelSetting });
  const level: NotificationLevel = target.scope === "server" || channelSetting === "default" ? inherited : channelSetting;
  const value: NotificationLevelChoice = muted ? "mute" : level;
  const effective = target.scope === "server"
    ? serverLevel
    : muted ? "none" : resolveEffectiveLevel({ server: serverLevel, channel: channelSetting, thread: null, muted: false });

  const levelName = useCallback((level: NotificationLevel) => formatMessage({ id: NOTIFICATION_LEVEL_LABEL_ID[level] }), [formatMessage]);
  const label = useCallback((level: NotificationLevelSetting) => levelName(level === "default" ? inherited : level), [inherited, levelName]);

  // A server: All / Only what involves me / Nothing. A channel with a mute
  // control: All / Only what involves me / Mute (Mute is its off switch).
  const hasMute = mute !== undefined;
  const options = useMemo<NotificationLevelOption[]>(() => {
    if (!hasMute) return NOTIFICATION_LEVELS.map((choice) => ({ value: choice, label: levelName(choice) }));
    const choices: NotificationLevelChoice[] = ["all", "mentions", "mute"];
    // A channel set to Nothing before Mute took its place keeps showing it.
    if (level === "none" && !muted) choices.splice(2, 0, "none");
    return choices.map((choice) => ({
      value: choice,
      label: choice === "mute" ? formatMessage({ id: "notifications.level.mute" }) : levelName(choice),
    }));
  }, [formatMessage, hasMute, level, levelName, muted]);

  const scope = target.scope;
  const id = target.scope === "server" ? target.serverId : target.channelId;
  const set = useCallback(async (choice: NotificationLevelChoice) => {
    if (choice === "mute") {
      await mute?.setMuted(true);
      return true;
    }
    // Unmute first; a failed unmute (it reports itself) leaves the level as it is.
    if (muted && (await mute?.setMuted(false)) === false) return false;
    if (choice === level) return true;
    // Choosing the server's own level in a channel goes back to following the
    // server, so a later server change still reaches the channel.
    const stored = scope === "channel" && choice === inherited ? "default" : choice;
    const ok = await useNotificationSettingsStore.getState().setLevel({ scope, id, serverId, level: stored });
    if (!ok) {
      toast.error(formatMessage({ id: "notifications.level.saveFailed" }));
      return false;
    }
    return true;
  }, [formatMessage, id, inherited, level, mute, muted, scope, serverId]);

  return { value, inherited, effective, muted, options, label, set };
}

/** The note under a picker: what Mute means, while it is the choice. */
export function useNotificationLevelNotes(model: Pick<NotificationLevelModel, "muted">): string[] {
  const { formatMessage } = useIntl();
  return model.muted ? [formatMessage({ id: "notifications.level.muteNote" })] : [];
}

/**
 * The level's icon. "Nothing" is BellMinus, not BellOff: BellOff means the
 * Activity mute (icon audit v7), which is shown separately from the level.
 */
export function levelIcon(level: NotificationLevel, size = 14): ReactElement {
  if (level === "all") return <BellRing size={size} />;
  if (level === "none") return <BellMinus size={size} />;
  return <Bell size={size} />;
}
