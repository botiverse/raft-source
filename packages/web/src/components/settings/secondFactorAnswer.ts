/**
 * The answer state and failure wording every second-step and re-verification
 * dialog shares: Two-step verification, Passkeys, Verify it's you
 * (VerifyItsYouDialog) and Delete Account (features/settings/account).
 */
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";

import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { MessageId } from "../../i18n/messages";
import { secondFactorFailureOf } from "./secondFactorApi";

/** What a failed call says, and where: under the field, or in a banner above the buttons. */
export type FailureCopy = { field?: string; banner?: string };
export type AnswerKind = "totp" | "backup_code" | "password";
/** What the person answered with: something typed, or a passkey. */
export type FailureKind = AnswerKind | "passkey" | "email_code";

const FIELD_FALLBACK: Record<Exclude<FailureKind, "passkey">, MessageId> = {
  totp: "settings.twoStep.codeInvalid",
  email_code: "accountDeletion.emailCodeInvalid",
  backup_code: "settings.twoStep.backupCodeInvalid",
  password: "settings.twoStep.passwordIncorrect",
};

/**
 * A failed call's copy for `answer`: the server's sentence (its codes only
 * picked wording, #wg-ax:#13 P3), under the field when what was typed was
 * refused, else in a banner. refusal-ok, by status and data: a 400 or 401 to
 * something typed is that answer refused; `lockedUntil` says until when (as a
 * local time, which the sentence can't); a 503 is "not available right now".
 */
export function useFailureCopy() {
  const { formatMessage } = useIntl();
  const { formatClock } = useTimeFormatter();
  return useCallback((err: unknown, answer: FailureKind): FailureCopy => {
    const failure = secondFactorFailureOf(err);
    if (failure.lockedUntil) {
      return { banner: formatMessage({ id: answer === "password" ? "settings.twoStep.reauthLocked" : "settings.twoStep.codeLocked" }, { time: formatClock(failure.lockedUntil) }) };
    }
    if (answer !== "passkey" && (failure.status === 400 || failure.status === 401)) {
      return { field: failure.sentence ?? formatMessage({ id: FIELD_FALLBACK[answer] }) };
    }
    if (failure.sentence) return { banner: failure.sentence };
    if (answer === "passkey" && failure.status !== undefined && failure.status < 500) return { banner: formatMessage({ id: "auth.secondFactor.passkeyInvalid" }) };
    if (failure.status === 503) return { banner: formatMessage({ id: answer === "passkey" ? "settings.passkeys.unavailable" : "settings.twoStep.unavailable" }) };
    return { banner: formatMessage({ id: "common.confirm.somethingWentWrong" }) };
  }, [formatClock, formatMessage]);
}

/**
 * A passkey rename refused: the server's sentence, on the name field for a
 * 400 (refusal-ok: the name refused; invalid_request only picked wording),
 * else in the banner.
 */
export function passkeyRenameFailure(err: unknown, formatMessage: IntlShape["formatMessage"]): FailureCopy {
  const failure = secondFactorFailureOf(err);
  if (failure.status === 400) return { field: failure.sentence ?? formatMessage({ id: "settings.passkeys.nameInvalid" }) };
  return { banner: failure.sentence ?? formatMessage({ id: "common.confirm.somethingWentWrong" }) };
}

/** The answer state every step shares: what is typed, and the last failure. */
export function useAnswer() {
  const [value, setValue] = useState("");
  const [failure, setFailure] = useState<FailureCopy>({});
  const [busy, setBusy] = useState(false);
  const change = useCallback((next: string) => {
    setValue(next);
    setFailure((current) => (current.field ? { ...current, field: undefined } : current));
  }, []);
  const reset = useCallback(() => {
    setValue("");
    setFailure({});
  }, []);
  return { value, change, reset, failure, setFailure, busy, setBusy };
}
