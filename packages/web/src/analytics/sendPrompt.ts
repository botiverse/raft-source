import type { ProductEventProperties } from "@botiverse/raft-shared";
import { trackEvent } from "./track";

export type SendPromptDefaultAgent = ProductEventProperties<"send_prompt_opened">["default_agent"];

/** The send-prompt dialog opened from a link; which agent it suggested. Never the prompt text. */
export function trackSendPromptOpened(defaultAgent: SendPromptDefaultAgent): void {
  trackEvent("send_prompt_opened", { default_agent: defaultAgent });
}

/** The dialog closed: sent or cancelled, whether the text was edited and the agent changed. */
export function trackSendPromptClosed(outcome: "sent" | "cancelled", edited: boolean, changedAgent: boolean): void {
  trackEvent("send_prompt_closed", { outcome, edited, changed_agent: changedAgent });
}
