import type { ReactNode } from "react";
import type { IntlShape } from "react-intl";
import type { ActivityTurnTriggerDisplay } from "@botiverse/raft-shared";
import { RefText } from "./RefText";

/** The trigger sentence from the server's names (`trigger.display`); `channelLabel` names its channel (channelDisplayName: a Lounge by its agent, never its slug). */
export function formatTriggerDisplay(formatMessage: IntlShape["formatMessage"], display: ActivityTurnTriggerDisplay, channelLabel: (name: string) => string): ReactNode {
  if (display.kind === "dm") {
    const peer = display.senderName ?? display.peerName;
    return peer
      ? formatMessage({ id: "activity.overview.trigger.dmFrom" }, { peer: `@${peer}` })
      : formatMessage({ id: "activity.overview.trigger.dm" });
  }
  const channel = <RefText key="channel" text={channelLabel(display.channelName)} />;
  if (!display.senderName) return formatMessage({ id: "activity.overview.trigger.target" }, { channel });
  return formatMessage(
    { id: display.kind === "thread" ? "activity.overview.trigger.thread" : "activity.overview.trigger.message" },
    { sender: `@${display.senderName}`, channel },
  );
}
