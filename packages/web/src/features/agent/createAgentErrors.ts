import type { IntlShape } from "react-intl";
import { refusalCodeOf } from "../../utils/apiErrorResponse";

/**
 * Why finishing server setup failed, after Cindy was created. Today's Server
 * answers these with the code as `error` and no sentence (routes/servers.ts
 * serverSetupErrorStatus), so the code picks local copy; read from `code`
 * first for when it sends one.
 */
// refusal-ok: these codes only pick wording and are not listed; needs the server to send a sentence first, then show it instead (the 424/403 statuses stay the honest signal).
export function onboardingCompleteErrorMessage(formatMessage: IntlShape["formatMessage"], err: unknown): string {
  const response = (err as { response?: { status?: number; data?: unknown } }).response;
  const code = refusalCodeOf(response?.data);
  if (code === "OFFICIAL_ONBOARDING_AGENT_NOT_USABLE") {
    return formatMessage({ id: "agent.create.cindyNotUsable" });
  }
  if (code === "LIVE_FACTS_UNAVAILABLE" || response?.status === 424) {
    return formatMessage({ id: "agent.create.cindyReadinessUnavailable" });
  }
  if (code === "INSUFFICIENT_PERMISSION" || response?.status === 403) {
    return formatMessage({ id: "agent.create.cindySetupPermission" });
  }
  if (typeof code === "string") {
    return formatMessage({ id: "agent.create.cindySetupErrorCode" }, { code });
  }
  return formatMessage({ id: "agent.create.cindySetupError" });
}

/** The banner's text, and whether it is the server's agent or seat limit. */
export type CreateError = { message: string; capacityLimit: boolean };
export const NO_CREATE_ERROR: CreateError = { message: "", capacityLimit: false };
export function localCreateError(message: string): CreateError {
  return { message, capacityLimit: false };
}
