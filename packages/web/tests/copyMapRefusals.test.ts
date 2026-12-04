import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { en } from "../src/i18n/messages/en";
import { checkoutErrorMessage } from "../src/utils/proCheckout";

// Refusal P3 slice B4c-2 (#wg-ax:#13): copy maps whose codes only picked wording now say the
// server's sentence; without one (the old shape, a 5xx), the local line.

const intl = createIntl({ locale: "en", messages: en as Record<string, string> });
const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

test("a checkout refused says the server's sentence; without one the caller's own line (undefined)", () => {
  const busy = "Billing is checking this server's other paid sources. Try again in a moment.";
  assert.equal(checkoutErrorMessage(refusal(409, { error: busy, code: "billing_source_check_busy" }), intl.formatMessage), busy);
  assert.equal(checkoutErrorMessage(refusal(409, { error: "billing_source_check_busy" }), intl.formatMessage), undefined);
  assert.equal(checkoutErrorMessage(refusal(500, { error: "Failed to start checkout" }), intl.formatMessage), undefined);
  // Its sentence names a request field: the local line, in both shapes.
  assert.equal(checkoutErrorMessage(refusal(400, { error: "seatQuantity must be at least 3 to cover current server usage", code: "seat_quantity_below_usage" }), intl.formatMessage), en["prepaidPro.seatsBelowUsage"]);
  assert.equal(checkoutErrorMessage(refusal(400, { error: "seat_quantity_below_usage" }), intl.formatMessage), en["prepaidPro.seatsBelowUsage"]);
});
