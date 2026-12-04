import assert from "node:assert/strict";

import { utcInstantFromDate } from "@botiverse/oar";

import { RUNTIME_ACCOUNT_USAGE_TEMPORARILY_UNAVAILABLE_CODE, runtimeAccountUsageSnapshotSchema } from "@botiverse/raft-shared";

import {
  accountUsageQuotaStatus,
  projectOarAccountUsageFailure,
  projectOarAccountUsageSnapshot,
  wireAccountUsageQuotaStatus,
  type OarAccountUsageSnapshot,
} from "./oarAdapter";

const OBSERVED_AT_MS = Date.parse("2026-08-26T09:00:00.000Z");
const BASE = {
  localAccountSlot: "/home/agent/.slock",
  collectorVersion: "1.0.19",
  observedAtMs: OBSERVED_AT_MS,
} as const;

function project(snapshot: OarAccountUsageSnapshot) {
  return projectOarAccountUsageSnapshot({ provider: "codex", snapshot, ...BASE });
}

/** Every projection must satisfy the wire schema, not merely typecheck. */
function assertOnWire(snapshot: unknown) {
  const parsed = runtimeAccountUsageSnapshotSchema.safeParse(snapshot);
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
}

test("raw email never reaches the snapshot; it is masked at the boundary", () => {
  const snapshot = project({
    kind: "available",
    email: "someone@example.com",
    rateLimited: false,
    windows: [{ label: "7 days", usedRatio: 0.5 }],
  } satisfies OarAccountUsageSnapshot);

  const serialized = JSON.stringify(snapshot);
  assert.ok(
    !serialized.includes("someone@example.com"),
    "raw email must not appear anywhere in the projected snapshot",
  );
  const label = snapshot.accounts[0]?.maskedLabel;
  assert.ok(label, "a maskable email must yield a masked label");
  assert.match(label, /[*•…]/u, "masked label must carry an explicit mask marker");
  assertOnWire(snapshot);
});

test("an unmaskable email is dropped rather than passed through", () => {
  const snapshot = project({
    kind: "available",
    email: "not-an-email",
    rateLimited: false,
    windows: [{ label: "7 days", usedRatio: 0.1 }],
  } satisfies OarAccountUsageSnapshot);

  assert.equal(snapshot.accounts[0]?.maskedLabel, undefined);
  assert.ok(!JSON.stringify(snapshot).includes("not-an-email"));
  assertOnWire(snapshot);
});

test("a failed read is an error account with NO windows, never zero usage", () => {
  const snapshot = projectOarAccountUsageFailure({ provider: "codex", ...BASE });
  assert.equal(snapshot.accounts[0]?.health, "error");
  assert.deepEqual(snapshot.accounts[0]?.windows, []);
  // The regression this pins: a consumer must not be able to read a failure as 0.
  assert.ok(
    !JSON.stringify(snapshot).includes("usedRatio"),
    "a failure must not carry a usedRatio in any form",
  );
  assertOnWire(snapshot);
});

test("unsupported and reauth_required carry no windows", () => {
  for (const kind of ["unsupported", "reauth_required"] as const) {
    const snapshot = project({ kind } satisfies OarAccountUsageSnapshot);
    assert.equal(snapshot.accounts[0]?.health, kind);
    assert.deepEqual(snapshot.accounts[0]?.windows, []);
    assert.ok(!JSON.stringify(snapshot).includes("usedRatio"));
    assertOnWire(snapshot);
  }
});

test("unsupported carries OAR's reason when Raft knows it; an unknown or absent one reads as plain unsupported; reauth carries none", () => {
  const known = project({ kind: "unsupported", reason: "quota_unavailable" } satisfies OarAccountUsageSnapshot);
  assert.equal(known.accounts[0]?.unsupportedReason, "quota_unavailable");
  assertOnWire(known);
  const unknown = project({ kind: "unsupported", reason: "some_future_reason" } as unknown as OarAccountUsageSnapshot);
  assert.equal("unsupportedReason" in unknown.accounts[0]!, false);
  assertOnWire(unknown);
  assert.equal("unsupportedReason" in project({ kind: "unsupported" } satisfies OarAccountUsageSnapshot).accounts[0]!, false);
  assert.equal("unsupportedReason" in project({ kind: "reauth_required", reason: "credentials_rejected" } satisfies OarAccountUsageSnapshot).accounts[0]!, false);
});

// OAR 0.113: Kimi's access token expired and awaits Kimi Code's refresh.
test("an unavailable reading is 'temporarily unavailable', neither an error nor zero usage", () => {
  const snapshot = projectOarAccountUsageSnapshot({ provider: "kimi", snapshot: { kind: "unavailable", reason: "access_token_expired" }, ...BASE });
  const account = snapshot.accounts[0];
  assert.equal(account?.health, "ok");
  assert.equal(account?.parseErrorCode, RUNTIME_ACCOUNT_USAGE_TEMPORARILY_UNAVAILABLE_CODE);
  assert.deepEqual(account?.windows.map((window) => window.status), ["parse_unavailable"]);
  assert.ok(!JSON.stringify(snapshot).includes("usedRatio"));
  assertOnWire(snapshot);
});

test("an out-of-range ratio becomes parse_unavailable and is never clamped", () => {
  const snapshot = project({
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "bad", usedRatio: 42 },
      { label: "also bad", usedRatio: Number.NaN },
    ],
  } satisfies OarAccountUsageSnapshot);

  const windows = snapshot.accounts[0]?.windows ?? [];
  assert.equal(windows.length, 2);
  for (const window of windows) {
    assert.equal(window.status, "parse_unavailable");
    assert.equal("usedRatio" in window, false, "an unreadable ratio must not be reported as a number");
  }
  assert.equal(snapshot.accounts[0]?.parseErrorCode, "oar_window_ratio_unreadable");
  assertOnWire(snapshot);
});

test("rateLimited maps to rate_limited health and a full window maps to limit_reached", () => {
  const snapshot = project({
    kind: "available",
    rateLimited: true,
    windows: [{
      label: "7 days",
      usedRatio: 1,
      resetsAt: utcInstant("2026-08-27T00:00:00.000Z"),
    }],
  } satisfies OarAccountUsageSnapshot);

  assert.equal(snapshot.accounts[0]?.health, "rate_limited");
  assert.equal(snapshot.accounts[0]?.windows[0]?.status, "limit_reached");
  assert.equal(snapshot.accounts[0]?.windows[0]?.resetsAt, "2026-08-27T00:00:00.000Z");
  assertOnWire(snapshot);
});

test("cs11: an epoch reset (Antigravity's unused Claude quota) is not sent as a reset", () => {
  const snapshot = project({
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "Claude Models · Weekly", usedRatio: 0, resetsAt: utcInstant("1970-01-01T00:00:00.000Z") },
      { label: "Gemini Models · Weekly", usedRatio: 0.02, resetsAt: utcInstant("2026-08-27T00:00:00.000Z") },
    ],
  } satisfies OarAccountUsageSnapshot);

  const [claude, gemini] = snapshot.accounts[0]?.windows ?? [];
  assert.equal(claude?.status, "ok");
  assert.equal(claude?.usedRatio, 0);
  assert.equal(claude && "resetsAt" in claude, false);
  assert.equal(gemini?.resetsAt, "2026-08-27T00:00:00.000Z");
  assertOnWire(snapshot);
});

test("accountKey is provider-scoped and does not reveal the local slot", async () => {
  const { createHash } = await import("node:crypto");
  for (const provider of ["codex", "claude", "kimi"] as const) {
    const expected = createHash("sha256")
      .update(`${provider}\u0000${BASE.localAccountSlot}`)
      .digest("hex");
    const snapshot = projectOarAccountUsageSnapshot({
      provider,
      snapshot: { kind: "unsupported" },
      ...BASE,
    });
    assert.equal(
      snapshot.accounts[0]?.accountKey,
      expected,
      `${provider} accountKey must identify the provider and local slot`,
    );
  }
});

/**
 * OAR's `utcInstantFromDate` returns `UtcInstant | null`, while
 * `AccountUsageWindow.resetsAt` is `UtcInstant | undefined`. Narrow by throwing
 * on an invalid fixture date rather than casting — a cast here would hide the
 * very mismatch the public types exist to surface.
 */
function utcInstant(iso: string) {
  const value = utcInstantFromDate(new Date(iso));
  if (value === null) throw new Error(`invalid fixture instant: ${iso}`);
  return value;
}

function windows(n: number) {
  return Array.from({ length: n }, (_, i) => ({ label: `Window ${i}`, usedRatio: 0.1 }));
}

test("an OAR snapshot at the wire's window ceiling still projects to a valid snapshot", () => {
  const snapshot = project({
    kind: "available",
    rateLimited: false,
    windows: windows(12),
  } satisfies OarAccountUsageSnapshot);

  assert.equal(snapshot.accounts[0]?.windows.length, 12);
  assert.equal(snapshot.accounts[0]?.health, "ok");
  assertOnWire(snapshot); // upper-bound positive control: 12 is accepted
});

test("an OAR snapshot ABOVE the wire's window ceiling becomes an explicit error, not a truncation", () => {
  const snapshot = project({
    kind: "available",
    rateLimited: false,
    windows: windows(13),
  } satisfies OarAccountUsageSnapshot);

  // Never silently keep the first 12 and present it as a successful reading.
  assert.equal(snapshot.accounts[0]?.health, "error", "an unrepresentable reading is an error");
  assert.deepEqual(snapshot.accounts[0]?.windows, [], "no window may survive an overflow");
  assert.ok(
    !JSON.stringify(snapshot).includes("usedRatio"),
    "an overflowed reading must not carry any usedRatio",
  );
  assertOnWire(snapshot); // and the result must itself be wire-valid
});

test("OAR's count of limit resets is carried per account; detail rows and odd counts never are", () => {
  const withResets = project({
    kind: "available",
    email: "someone@example.com",
    rateLimited: true,
    windows: [{ label: "5 hours", usedRatio: 1 }],
    limitResets: { available: 2, resets: [{ id: "credit-1", status: "available", title: "Reset" }] },
  } satisfies OarAccountUsageSnapshot);
  assert.equal(withResets.accounts[0]?.limitResetsAvailable, 2);
  assert.ok(!JSON.stringify(withResets).includes("credit-1"), "reset ids and details stay on the Computer");
  assertOnWire(withResets);

  const none = project({ kind: "available", rateLimited: false, windows: [], limitResets: { available: 0 } } satisfies OarAccountUsageSnapshot);
  assert.equal(none.accounts[0]?.limitResetsAvailable, 0, "zero is a reading, not an absence");
  assertOnWire(none);

  const absent = project({ kind: "available", rateLimited: false, windows: [] } satisfies OarAccountUsageSnapshot);
  assert.equal("limitResetsAvailable" in absent.accounts[0]!, false, "a runtime that reports none sends nothing");

  for (const available of [-1, 1.5, 1000, Number.NaN]) {
    const odd = project({ kind: "available", rateLimited: false, windows: [], limitResets: { available } } satisfies OarAccountUsageSnapshot);
    assert.equal("limitResetsAvailable" in odd.accounts[0]!, false, `count ${available} is not carried`);
    assertOnWire(odd);
  }
});

test("OAR's Codex credits are carried per account; an odd balance is dropped, never the credits", () => {
  // The reported case: weekly window used up, credits left, so OAR says not rate limited.
  const spending = project({
    kind: "available",
    rateLimited: false,
    windows: [{ label: "Weekly", usedRatio: 1 }],
    credits: { available: true, unlimited: false, balance: "30784" },
  } satisfies OarAccountUsageSnapshot);
  assert.deepEqual(spending.accounts[0]?.credits, { available: true, unlimited: false, balance: "30784" });
  assert.equal(spending.accounts[0]?.health, "ok", "credits keep the account usable");
  assert.equal(spending.accounts[0]?.windows[0]?.status, "limit_reached", "the window itself is still full");
  assertOnWire(spending);

  const absent = project({ kind: "available", rateLimited: false, windows: [] } satisfies OarAccountUsageSnapshot);
  assert.equal("credits" in absent.accounts[0]!, false, "unknown stays absent");

  for (const balance of ["30784 credits", "", "1".repeat(40)]) {
    const odd = project({ kind: "available", rateLimited: false, windows: [], credits: { available: true, balance } } satisfies OarAccountUsageSnapshot);
    assert.deepEqual(odd.accounts[0]?.credits, { available: true }, `balance ${JSON.stringify(balance)}`);
    assertOnWire(odd);
  }
});

test("OAR's window scope is forwarded as given; an absent one stays absent, an unsafe model name is dropped", () => {
  const snapshot = projectOarAccountUsageSnapshot({
    provider: "claude",
    snapshot: {
      kind: "available",
      rateLimited: false,
      windows: [
        { label: "Current session", usedRatio: 0.2, id: "five_hour", scope: { kind: "account" } },
        { label: "Current week (all models)", usedRatio: 0.6, id: "seven_day", scope: { kind: "account" } },
        { label: "Current week (OAuth apps)", usedRatio: 0.1, id: "seven_day_oauth_apps" },
        { label: "Current week (Opus)", usedRatio: 1, id: "model_scoped:Opus", scope: { kind: "model", name: "Opus" } },
        { label: "Current week (Odd)", usedRatio: 0.3, scope: { kind: "model", name: "bad\u0007name" } },
      ],
    } satisfies OarAccountUsageSnapshot,
    ...BASE,
  });
  const windows = snapshot.accounts[0]!.windows;
  assert.deepEqual(windows.map((window) => window.scope), [
    { kind: "account" },
    { kind: "account" },
    undefined,
    { kind: "model", name: "Opus" },
    undefined,
  ]);
  assert.equal("scope" in windows[2]!, false, "no scope is not sent as an account scope");
  assert.equal(windows[3]!.status, "limit_reached");
  assertOnWire(snapshot);
});

test("OAR 0.103's models scope (Antigravity's model groups) is forwarded with the group's name; an unsafe one is dropped", () => {
  const snapshot = projectOarAccountUsageSnapshot({
    provider: "antigravity",
    snapshot: {
      kind: "available",
      rateLimited: false,
      windows: [
        { label: "Gemini Models · Weekly", usedRatio: 1, id: "gemini_weekly", scope: { kind: "models", name: "Gemini Models" } },
        { label: "Claude and GPT models · 5h", usedRatio: 0.25, id: "claude_5h", scope: { kind: "models", name: "Claude and GPT models" } },
        { label: "Odd · Weekly", usedRatio: 0.1, scope: { kind: "models", name: "bad\u0007group" } },
      ],
    } satisfies OarAccountUsageSnapshot,
    ...BASE,
  });
  const account = snapshot.accounts[0]!;
  assert.deepEqual(account.windows.map((window) => window.scope), [
    { kind: "models", name: "Gemini Models" },
    { kind: "models", name: "Claude and GPT models" },
    undefined,
  ]);
  assert.equal(account.windows[0]!.status, "limit_reached", "one group used up shows on its own window");
  assert.equal(account.health, "ok", "the account is rate limited only as OAR says (every group used up, no credits)");
  assertOnWire(snapshot);
});

test("reauth_required and unavailable carry masked lastAccount identity when OAR reports one (#oar-raft:#42)", () => {
  const reauthEmail = projectOarAccountUsageSnapshot({
    provider: "claude",
    snapshot: { kind: "reauth_required", reason: "not_authenticated", lastAccount: { email: "someone@example.com", displayName: "Someone" } },
    ...BASE,
  });
  assert.equal(reauthEmail.accounts[0]?.health, "reauth_required");
  assert.equal(reauthEmail.accounts[0]?.maskedLabel, "s****ne@example.com");
  assert.equal(reauthEmail.accounts[0]?.displayName, undefined, "displayName omitted when masked email is present");
  assert.ok(!JSON.stringify(reauthEmail).includes("someone@example.com"));
  assertOnWire(reauthEmail);

  const reauthNameOnly = projectOarAccountUsageSnapshot({
    provider: "claude",
    snapshot: { kind: "reauth_required", reason: "not_authenticated", lastAccount: { displayName: "Ada" } },
    ...BASE,
  });
  assert.equal(reauthNameOnly.accounts[0]?.maskedLabel, undefined);
  assert.equal(reauthNameOnly.accounts[0]?.displayName, "Ada");
  assertOnWire(reauthNameOnly);

  const unavailableEmail = projectOarAccountUsageSnapshot({
    provider: "kimi",
    snapshot: { kind: "unavailable", reason: "access_token_expired", lastAccount: { email: "ada.lovelace@example.com" } },
    ...BASE,
  });
  assert.equal(unavailableEmail.accounts[0]?.maskedLabel, "ada****elace@example.com");
  assert.equal(unavailableEmail.accounts[0]?.parseErrorCode, RUNTIME_ACCOUNT_USAGE_TEMPORARILY_UNAVAILABLE_CODE);
  assertOnWire(unavailableEmail);
});

test("#proj-runtime:#98: accountUsageQuotaStatus and wireAccountUsageQuotaStatus classify clear, exhausted, and unusable safely", () => {
  const now = OBSERVED_AT_MS;
  const reset5h = utcInstantFromDate(new Date(now + 4 * 60 * 60_000))!;
  const reset7d = utcInstantFromDate(new Date(now + 3 * 24 * 60 * 60_000))!;

  // Clear: account-level windows all < 1 and not rateLimited.
  const clearSnap: OarAccountUsageSnapshot = {
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "5-hour", usedRatio: 0.19, resetsAt: reset5h },
      { label: "Weekly", usedRatio: 0.42, resetsAt: reset7d },
    ],
  };
  assert.deepEqual(accountUsageQuotaStatus(clearSnap, now), { kind: "clear" });
  assert.deepEqual(wireAccountUsageQuotaStatus(project(clearSnap), now), { kind: "clear" });

  // Exhausted: picks latest full account-level reset.
  const fullSnap: OarAccountUsageSnapshot = {
    kind: "available",
    rateLimited: true,
    windows: [
      { label: "5-hour", usedRatio: 1, resetsAt: reset5h },
      { label: "Weekly", usedRatio: 1, resetsAt: reset7d },
    ],
  };
  assert.deepEqual(accountUsageQuotaStatus(fullSnap, now), { kind: "exhausted", fullWindowCount: 2, resetsAt: reset7d });
  assert.deepEqual(wireAccountUsageQuotaStatus(project(fullSnap), now), { kind: "exhausted", fullWindowCount: 2, resetsAt: reset7d });

  // rateLimited=true with windows < 1 is still exhausted, never clear.
  const rlSnap: OarAccountUsageSnapshot = {
    kind: "available",
    rateLimited: true,
    windows: [{ label: "5-hour", usedRatio: 0.5, resetsAt: reset5h }],
  };
  assert.deepEqual(accountUsageQuotaStatus(rlSnap, now), { kind: "exhausted", fullWindowCount: 0 });
  assert.deepEqual(wireAccountUsageQuotaStatus(project(rlSnap), now), { kind: "exhausted", fullWindowCount: 0 });

  // Model-group-only windows (Antigravity) are unusable for whole-account release, never clear.
  const modelGroupSnap: OarAccountUsageSnapshot = {
    kind: "available",
    rateLimited: false,
    windows: [{ label: "Gemini", usedRatio: 0.1, scope: { kind: "models", name: "gemini" } }],
  };
  assert.deepEqual(accountUsageQuotaStatus(modelGroupSnap, now), { kind: "unusable" });
  assert.deepEqual(wireAccountUsageQuotaStatus(project(modelGroupSnap), now), { kind: "unusable" });

  // Model-scoped window at 100% alongside <1 account windows must NOT return clear (prevents retry thrash on Claude Sonnet / Codex Spark limits).
  const modelScopedFull: OarAccountUsageSnapshot = {
    kind: "available",
    rateLimited: false,
    windows: [
      { label: "5-hour", usedRatio: 0.25, resetsAt: reset5h },
      { label: "Sonnet weekly", usedRatio: 1, resetsAt: reset7d, scope: { kind: "model", name: "claude-sonnet" } },
    ],
  };
  assert.deepEqual(accountUsageQuotaStatus(modelScopedFull, now), { kind: "unusable" });
  assert.deepEqual(wireAccountUsageQuotaStatus(project(modelScopedFull), now), { kind: "unusable" });

  // Unavailable / reauth / empty snapshots are unusable, never clear.
  assert.deepEqual(accountUsageQuotaStatus({ kind: "unavailable", reason: "access_token_expired" }, now), { kind: "unusable" });
  assert.deepEqual(wireAccountUsageQuotaStatus(project({ kind: "unavailable", reason: "access_token_expired" }), now), { kind: "unusable" });
  assert.deepEqual(wireAccountUsageQuotaStatus(project({ kind: "reauth_required", reason: "not_authenticated" }), now), { kind: "unusable" });
});
