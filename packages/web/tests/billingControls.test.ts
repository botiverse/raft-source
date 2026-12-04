import assert from "node:assert/strict";
import { getBillingControlsState } from "../src/utils/billingControls";

test("a pending AppSumo reservation suppresses Stripe purchase without granting Pro", () => {
  const pending = getBillingControlsState({ plan: "free", source: "server", appsumoBillingReserved: true });
  assert.equal(pending.canCheckout, false);
  assert.equal(pending.hasEntitlingSubscription, false);
  assert.equal(getBillingControlsState({ plan: "free", source: "server", appsumoBillingReserved: false }).canCheckout, true);
});

test("billing controls allow checkout for non-entitling subscription rows", () => {
  for (const subscriptionStatus of ["canceled", "incomplete", null] as const) {
    const state = getBillingControlsState({ plan: "free", subscriptionStatus });
    assert.equal(state.hasEntitlingSubscription, false);
    assert.equal(state.canCheckout, true);
    assert.equal(state.canUpdatePacks, false);
    assert.equal(state.canOpenPortal, false);
  }
});

test("billing controls reserve pack updates for entitling Pro subscriptions", () => {
  const activePro = getBillingControlsState({ plan: "pro", subscriptionStatus: "active" });
  assert.equal(activePro.canCheckout, false);
  assert.equal(activePro.canUpdatePacks, true);
  assert.equal(activePro.canOpenPortal, true);

  const pastDuePro = getBillingControlsState({ plan: "pro", subscriptionStatus: "past_due" });
  assert.equal(pastDuePro.canCheckout, false);
  assert.equal(pastDuePro.canUpdatePacks, true);
  assert.equal(pastDuePro.canOpenPortal, true);

  const activeFreeProjection = getBillingControlsState({ plan: "free", subscriptionStatus: "active" });
  assert.equal(activeFreeProjection.canCheckout, false);
  assert.equal(activeFreeProjection.canUpdatePacks, false);
  assert.equal(activeFreeProjection.canOpenPortal, true);
});

test("billing controls do not expose checkout for internal entitlement states", () => {
  for (const plan of ["founder", "partner"] as const) {
    const internalEntitlement = getBillingControlsState({ plan, subscriptionStatus: null });
    assert.equal(internalEntitlement.hasEntitlingSubscription, false);
    assert.equal(internalEntitlement.canCheckout, false);
    assert.equal(internalEntitlement.canUpdatePacks, false);
    assert.equal(internalEntitlement.canOpenPortal, false);

    const withSubscription = getBillingControlsState({ plan, subscriptionStatus: "active" });
    assert.equal(withSubscription.hasEntitlingSubscription, false);
    assert.equal(withSubscription.canCheckout, false);
    assert.equal(withSubscription.canUpdatePacks, false);
    assert.equal(withSubscription.canOpenPortal, false);
  }
});

test("the portal opens wherever the server paid through Stripe: prepaid time, an ended subscription (task #36); never for internal plans or AppSumo", () => {
  assert.equal(getBillingControlsState({ plan: "pro", source: "prepaid", stripePortal: true }).canOpenPortal, true);
  assert.equal(getBillingControlsState({ plan: "free", source: "server", stripePortal: true }).canOpenPortal, true);
  assert.equal(getBillingControlsState({ plan: "free", subscriptionStatus: "canceled", stripePortal: true }).canOpenPortal, true);
  // Nothing paid through Stripe (or an older server that doesn't say): nothing to show there.
  assert.equal(getBillingControlsState({ plan: "pro", source: "prepaid", stripePortal: false }).canOpenPortal, false);
  assert.equal(getBillingControlsState({ plan: "free", subscriptionStatus: "canceled" }).canOpenPortal, false);
  for (const input of [
    { plan: "partner", stripePortal: true },
    { plan: "pro", source: "appsumo", stripePortal: true },
    { plan: "free", appsumoBillingReserved: true, stripePortal: true },
  ] as const) {
    assert.equal(getBillingControlsState(input).canOpenPortal, false, JSON.stringify(input));
  }
});
