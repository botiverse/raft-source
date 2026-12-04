import type { IntlShape } from "react-intl";
import type { MessageId } from "../../i18n/messages";
import type { SecondFactorFailure } from "../settings/secondFactorApi";
import type { SignInSecondFactorMethod } from "./secondFactorSignIn";

/** Where a refused code entry says it: under the field, or in a banner (SecondFactorCodeEntry's CodeFailure without its terminal kind). */
export type CodeRefusalCopy = { kind: "field"; message: string } | { kind: "banner"; message: string };

/**
 * A refused code or passkey as the entry shows it: the server's sentence (its
 * codes only picked wording, #wg-ax:#13 P3), under the field when what was
 * typed was refused, else in a banner. refusal-ok, by status: a 400 to a typed
 * code is that code refused; a 503 is "not available right now".
 */
export function codeRefusalCopy(
  failure: SecondFactorFailure,
  method: SignInSecondFactorMethod,
  formatMessage: IntlShape["formatMessage"],
  generic: MessageId,
): CodeRefusalCopy {
  if (method !== "passkey" && failure.status === 400) {
    return { kind: "field", message: failure.sentence ?? formatMessage({ id: method === "backup_code" ? "auth.secondFactor.backupCodeInvalid" : "auth.secondFactor.codeInvalid" }) };
  }
  if (failure.sentence) return { kind: "banner", message: failure.sentence };
  if (failure.status === 503) return { kind: "banner", message: formatMessage({ id: "auth.secondFactor.unavailable" }) };
  if (method === "passkey" && failure.status !== undefined && failure.status < 500) return { kind: "banner", message: formatMessage({ id: "auth.secondFactor.passkeyInvalid" }) };
  return { kind: "banner", message: formatMessage({ id: generic }) };
}
