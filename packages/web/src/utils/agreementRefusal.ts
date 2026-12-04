import { refusalCodeOf } from "./apiErrorResponse";

export type AgreementRefusalCode = "agreement_required" | "agreement_changed";

/**
 * A join refused until the person accepts the server's agreement (409, with
 * the agreement in the body): `agreement_required`, or `agreement_changed`
 * when the version they saw is no longer current. Read from `code`, or from
 * `error` where today's Server sends the code (serverAgreementService.ts
 * agreementErrorResponse).
 */
export function agreementRefusalCodeOf(data: unknown): AgreementRefusalCode | null {
  const code = refusalCodeOf(data);
  return code === "agreement_required" || code === "agreement_changed" ? code : null;
}
