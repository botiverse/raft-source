import { describe, expect, it } from "vitest";
import { activityDetailWithDeliveryHold, deliveryHoldActivityText } from "./deliveryHoldActivityText";

const UNTIL = Date.parse("2026-12-14T14:14:30.000Z");

describe("deliveryHoldActivityText", () => {
  it("says a provider limit and when it ends, in UTC", () => {
    expect(deliveryHoldActivityText({ reason: "provider_limit", untilMs: UNTIL, since: 1 }, "claude"))
      .toBe("can't respond: Claude Code usage limit reached, until 2026-12-14 14:14 UTC");
    expect(deliveryHoldActivityText({ reason: "provider_limit", since: 1 }, "claude"))
      .toBe("can't respond: Claude Code usage limit reached");
  });

  it("prefers the reported reset and names a model's own window", () => {
    expect(deliveryHoldActivityText({ reason: "provider_limit", detail: "quota_exhausted", model: "Fable", window: "seven_day", untilMs: UNTIL + 60_000, resetsAtMs: UNTIL, since: 1 }, "claude"))
      .toBe("can't respond: Claude Code Fable usage limit reached, until 2026-12-14 14:14 UTC");
  });

  it("keeps a daemon-named model on one line", () => {
    expect(deliveryHoldActivityText({ reason: "provider_limit", model: "Fa\nble", since: 1 }, "claude")).not.toContain("\n");
  });

  it("says a credential hold without an end", () => {
    expect(deliveryHoldActivityText({ reason: "credential_invalid", since: 1 }, "claude"))
      .toBe("can't respond: its Claude Code sign-in is not valid");
  });
});

describe("activityDetailWithDeliveryHold", () => {
  const hold = { reason: "provider_limit" as const, untilMs: UNTIL, since: 1 };

  it("adds the hold to an online agent's status detail", () => {
    expect(activityDetailWithDeliveryHold("", "online", hold, "claude"))
      .toBe("can't respond: Claude Code usage limit reached, until 2026-12-14 14:14 UTC");
    expect(activityDetailWithDeliveryHold("Idle", "online", hold, "claude"))
      .toBe("Idle; can't respond: Claude Code usage limit reached, until 2026-12-14 14:14 UTC");
  });

  it("leaves the detail as it is when not held or offline", () => {
    expect(activityDetailWithDeliveryHold("Idle", "online", undefined, "claude")).toBe("Idle");
    expect(activityDetailWithDeliveryHold("", "offline", hold, "claude")).toBe("");
  });
});
