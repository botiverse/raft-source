import { sharedModule } from "../../boot/sharedModule";

export const loadAgentVoiceCallCard = sharedModule(() =>
  import("./AgentVoiceCallCard").then((mod) => ({ default: mod.AgentVoiceCallCard })),
);
