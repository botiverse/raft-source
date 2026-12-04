import type { IntlShape } from "react-intl";
import type { NameValidationReason } from "@botiverse/raft-shared";

import type { MessageId } from "./messages";

/**
 * Format a name-validation failure entirely from the catalog.
 *
 * `validateName` from @botiverse/raft-shared interpolates a label into an ENGLISH
 * sentence frame. Passing it a translated label therefore yields a
 * mixed-language string ("频道名称 is required") — which reads worse than
 * leaving the whole thing English, and is invisible to a scanner because no
 * English literal appears at the call site. Localized surfaces must take the
 * reason code and build the whole sentence here instead.
 *
 * `label` is a MessageId, not a string, so a call site cannot accidentally pass
 * raw English back in.
 */
export function formatNameValidationError(
  reason: NameValidationReason | null,
  label: MessageId,
  formatMessage: IntlShape["formatMessage"],
): string | null {
  if (!reason) return null;
  const labelText = formatMessage({ id: label });
  switch (reason.code) {
    case "required":
      return formatMessage({ id: "validation.name.required" }, { label: labelText });
    case "tooShort":
      return formatMessage({ id: "validation.name.tooShort" }, { label: labelText, min: reason.minLength });
    case "tooLong":
      return formatMessage({ id: "validation.name.tooLong" }, { label: labelText, max: reason.maxLength });
    case "pattern":
      return formatMessage({ id: "validation.name.pattern" }, { label: labelText });
    case "mixedScript":
      return formatMessage({ id: "validation.name.mixedScript" }, { label: labelText });
    case "reserved":
      return formatMessage({ id: "validation.name.reserved" }, { label: labelText, handle: reason.handle });
    case "confusable":
      return formatMessage({ id: "validation.name.confusable" }, { label: labelText });
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}
