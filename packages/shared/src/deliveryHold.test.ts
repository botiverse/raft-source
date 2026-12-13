import { describe, expect, it } from "vitest";
import { DELIVERY_HOLD_TRANSIENT_MIN_MS, isAgentDeliveryRejectedReason, isDeliveryHoldReleaseEvidence, isStatedDeliveryHold, parseAgentDeliveryHoldMessage, parseDeliveryHoldActivityDiagnostic, readDeliveryHoldLogEvent, sameDeliveryHold } from "./index";

describe("parseDeliveryHoldActivityDiagnostic", () => {
  it("keeps a credential hold with its sub-reason", () => {
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "credential_invalid", detail: "user_reauth", since: 10, untilMs: 99 }))
      .toEqual({ reason: "credential_invalid", detail: "user_reauth", since: 10 });
  });

  it("keeps a provider-limit hold with its kind and reported end", () => {
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "provider_limit", detail: "quota_exhausted", untilMs: 500, since: 10 }))
      .toEqual({ reason: "provider_limit", detail: "quota_exhausted", untilMs: 500, since: 10 });
  });

  it("#106: keeps a provider limit's model, window and reported reset; drops an unknown window or a bad model", () => {
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "provider_limit", detail: "quota_exhausted", untilMs: 500, since: 10, model: " Fable ", window: "seven_day", resetsAtMs: 490 }))
      .toEqual({ reason: "provider_limit", detail: "quota_exhausted", untilMs: 500, since: 10, model: "Fable", window: "seven_day", resetsAtMs: 490 });
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "provider_limit", since: 10, model: "x".repeat(65), window: "fortnight", resetsAtMs: -1 }))
      .toEqual({ reason: "provider_limit", since: 10 });
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "credential_invalid", since: 10, model: "Fable", window: "seven_day" }))
      .toEqual({ reason: "credential_invalid", since: 10 });
  });

  it("keeps the hold but drops a sub-reason it does not know (a newer daemon)", () => {
    expect(parseDeliveryHoldActivityDiagnostic({ reason: "provider_limit", detail: "weekly_cap", since: 10 }))
      .toEqual({ reason: "provider_limit", since: 10 });
  });

  it.each([
    null,
    undefined,
    "provider_limit",
    [],
    { reason: "provider_limit" },
    { reason: "provider_limit", since: -1 },
    { reason: "provider_limit", since: Number.NaN },
    { reason: "maintenance", since: 10 },
  ])("is no hold for %j", (value) => {
    expect(parseDeliveryHoldActivityDiagnostic(value)).toBeNull();
  });
});

describe("isStatedDeliveryHold", () => {
  it("states a rate-limit wait only from DELIVERY_HOLD_TRANSIENT_MIN_MS; quota and credential holds always", () => {
    const transient = (waitMs: number) => ({ reason: "provider_limit" as const, detail: "transient_rate_limit" as const, untilMs: 1_000 + waitMs, since: 1_000 });
    expect(isStatedDeliveryHold(transient(DELIVERY_HOLD_TRANSIENT_MIN_MS - 1))).toBe(false);
    expect(isStatedDeliveryHold(transient(DELIVERY_HOLD_TRANSIENT_MIN_MS))).toBe(true);
    expect(isStatedDeliveryHold({ reason: "provider_limit", detail: "transient_rate_limit", since: 1 }), "no known end").toBe(false);
    expect(isStatedDeliveryHold({ reason: "provider_limit", detail: "quota_exhausted", untilMs: 2, since: 1 })).toBe(true);
    expect(isStatedDeliveryHold({ reason: "credential_invalid", since: 1 })).toBe(true);
  });
});

describe("sameDeliveryHold", () => {
  it("compares by value, absent equal to absent", () => {
    expect(sameDeliveryHold(undefined, null)).toBe(true);
    expect(sameDeliveryHold({ reason: "provider_limit", untilMs: 5, since: 1 }, undefined)).toBe(false);
    expect(sameDeliveryHold({ reason: "provider_limit", untilMs: 5, since: 1 }, { reason: "provider_limit", untilMs: 5, since: 1 })).toBe(true);
    expect(sameDeliveryHold({ reason: "provider_limit", untilMs: 5, since: 1 }, { reason: "provider_limit", untilMs: 6, since: 1 })).toBe(false);
    expect(sameDeliveryHold({ reason: "credential_invalid", detail: "user_reauth", since: 1 }, { reason: "credential_invalid", detail: "user_reauth", since: 2 }), "the same rejection recorded again").toBe(true);
  });

  it("#106: a provider limit's model, window or reported reset changing is a change", () => {
    const fable = { reason: "provider_limit" as const, untilMs: 5, since: 1, model: "Fable", window: "seven_day" as const, resetsAtMs: 4 };
    expect(sameDeliveryHold(fable, { ...fable, since: 2 })).toBe(true);
    expect(sameDeliveryHold(fable, { ...fable, model: "Opus" })).toBe(false);
    expect(sameDeliveryHold(fable, { ...fable, window: "five_hour" })).toBe(false);
    expect(sameDeliveryHold(fable, { ...fable, resetsAtMs: 3 })).toBe(false);
  });
});

describe("parseAgentDeliveryHoldMessage", () => {
  it("reads a provider-limit hold with its times", () => {
    expect(parseAgentDeliveryHoldMessage({ type: "agent:delivery:hold", agentId: "a", launchId: "l", state: "held", reason: "provider_limit", untilMs: 500, nextTrialAtMs: 300 }))
      .toEqual({ agentId: "a", launchId: "l", state: "held", reason: "provider_limit", untilMs: 500, nextTrialAtMs: 300, releaseCause: null });
  });

  it("keeps untilMs only on a provider limit and drops bad times", () => {
    expect(parseAgentDeliveryHoldMessage({ type: "agent:delivery:hold", agentId: "a", state: "released", reason: "credential_invalid", untilMs: 500, nextTrialAtMs: -1 }))
      .toEqual({ agentId: "a", launchId: null, state: "released", reason: "credential_invalid", untilMs: null, nextTrialAtMs: null, releaseCause: null });
  });

  it("#106: reads a released frame's cause; an unknown one is other, absent is null; never on held", () => {
    const released = { type: "agent:delivery:hold", agentId: "a", state: "released", reason: "provider_limit" };
    expect(parseAgentDeliveryHoldMessage({ ...released, releaseCause: "trial_passed" })?.releaseCause).toBe("trial_passed");
    expect(parseAgentDeliveryHoldMessage({ ...released, releaseCause: "moon_phase" })?.releaseCause).toBe("other");
    expect(parseAgentDeliveryHoldMessage(released)?.releaseCause).toBeNull();
    expect(parseAgentDeliveryHoldMessage({ ...released, state: "held", releaseCause: "ledger" })?.releaseCause).toBeNull();
  });

  it("#106: only a ledger release, a passed trial or an older daemon's release (no cause) is evidence", () => {
    expect(isDeliveryHoldReleaseEvidence("ledger")).toBe(true);
    expect(isDeliveryHoldReleaseEvidence("trial_passed")).toBe(true);
    expect(isDeliveryHoldReleaseEvidence(null)).toBe(true);
    for (const cause of ["wait_ended", "stopped", "left", "superseded", "other"] as const) expect(isDeliveryHoldReleaseEvidence(cause)).toBe(false);
  });

  it.each([
    { type: "agent:delivery:hold", agentId: "", state: "held", reason: "provider_limit" },
    { type: "agent:delivery:hold", agentId: "a", state: "paused", reason: "provider_limit" },
    { type: "agent:delivery:hold", agentId: "a", state: "held", reason: "maintenance" },
    { type: "agent:delivery:rejected", agentId: "a", state: "held", reason: "provider_limit" },
  ])("is null for %j", (value) => {
    expect(parseAgentDeliveryHoldMessage(value)).toBeNull();
  });
});

describe("isAgentDeliveryRejectedReason", () => {
  it("knows no_process and held", () => {
    expect(isAgentDeliveryRejectedReason("no_process")).toBe(true);
    expect(isAgentDeliveryRejectedReason("held")).toBe(true);
    expect(isAgentDeliveryRejectedReason("idle")).toBe(false);
  });
});

describe("readDeliveryHoldLogEvent", () => {
  it("reads a held row's hold and a released row; anything else is not one", () => {
    expect(readDeliveryHoldLogEvent({ state: "held", hold: { reason: "credential_invalid", detail: "billing", since: 5, account: "x" } }))
      .toEqual({ state: "held", hold: { reason: "credential_invalid", detail: "billing", since: 5 } });
    expect(readDeliveryHoldLogEvent({ state: "released" })).toEqual({ state: "released" });
    for (const value of [null, "held", [], { state: "held" }, { state: "held", hold: { reason: "maintenance", since: 1 } }, { state: "paused" }]) {
      expect(readDeliveryHoldLogEvent(value)).toBeNull();
    }
  });
});
