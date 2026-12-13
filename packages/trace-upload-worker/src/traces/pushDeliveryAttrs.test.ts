import assert from "node:assert/strict";
import type { LocalEventRecord } from "./otlp";
import {
  normalizeMobilePushDeliveryId,
  sanitizeMobilePushDeliveryEvent,
} from "./pushDeliveryAttrs";

const VALID_UUID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

function event(name: string, attrs?: Record<string, unknown>): LocalEventRecord {
  return {
    type: "event",
    schema_version: 1,
    name,
    surface: "web",
    time: "2026-11-26T08:00:00.000Z",
    ...(attrs ? { attrs: attrs as LocalEventRecord["attrs"] } : {}),
  };
}

test("normalizeMobilePushDeliveryId accepts valid UUIDs (case-insensitive) and normalizes to lowercase", () => {
  assert.equal(normalizeMobilePushDeliveryId(VALID_UUID), VALID_UUID);
  assert.equal(normalizeMobilePushDeliveryId(VALID_UUID.toUpperCase()), VALID_UUID);
  for (const invalid of [
    undefined,
    null,
    12345,
    "",
    "not-a-uuid",
    "user@example.com",
    `${VALID_UUID} `,
    ` ${VALID_UUID}`,
    `${VALID_UUID}-extra`,
    "3f2b8c1e9a4d4e6f8b7a1c2d3e4f5a6b", // missing hyphens
    "gggggggg-9a4d-4e6f-8b7a-1c2d3e4f5a6b", // non-hex
  ]) {
    assert.equal(normalizeMobilePushDeliveryId(invalid), null, JSON.stringify(invalid));
  }
});

test("mobile.push.{received,presented,opened} pass through with lowercase delivery_id and validated attrs", () => {
  const received = sanitizeMobilePushDeliveryEvent(event("mobile.push.received", {
    clientPlatform: "android",
    appVersion: "1.31.0",
    app_build: "13100",
    delivery_id: VALID_UUID.toUpperCase(),
    transport: "FCM",
    manufacturer: "Xiaomi",
    os_version: 35,
    app_state: "background",
    gms_available: true,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680000456,
    buffer_dropped_count: 0,
    push_category: "DM",
  }));
  assert.deepEqual(received?.attrs, {
    clientPlatform: "android",
    appVersion: "1.31.0",
    app_build: "13100",
    delivery_id: VALID_UUID,
    transport: "fcm",
    manufacturer: "xiaomi",
    os_version: "35",
    app_state: "background",
    gms_available: true,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680000456,
    buffer_dropped_count: 0,
    push_category: "dm",
  });

  const presented = sanitizeMobilePushDeliveryEvent(event("mobile.push.presented", {
    clientPlatform: "ios",
    appVersion: "1.31.0",
    delivery_id: VALID_UUID,
    transport: "apns",
    manufacturer: "apple",
    os_version: "18.2",
    app_state: "foreground",
    presented: false,
    suppress_reason: "permission_off",
    dnd_active: false,
    inferred_from_center: true,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680001123,
  }));
  assert.deepEqual(presented?.attrs, {
    clientPlatform: "ios",
    appVersion: "1.31.0",
    delivery_id: VALID_UUID,
    transport: "apns",
    manufacturer: "apple",
    os_version: "18.2",
    app_state: "foreground",
    presented: false,
    suppress_reason: "permission_off",
    dnd_active: false,
    inferred_from_center: true,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680001123,
  });

  const opened = sanitizeMobilePushDeliveryEvent(event("mobile.push.opened", {
    delivery_id: VALID_UUID,
    transport: "mobile_socket",
    manufacturer: "redmi",
    open_surface: "system_tray",
  }));
  assert.deepEqual(opened?.attrs, {
    delivery_id: VALID_UUID,
    transport: "mobile_socket",
    manufacturer: "redmi",
    open_surface: "system_tray",
  });
});

test("mobile.push.* events with missing or invalid delivery_id are dropped completely (returns null)", () => {
  for (const name of ["mobile.push.received", "mobile.push.presented", "mobile.push.opened"]) {
    assert.equal(sanitizeMobilePushDeliveryEvent(event(name)), null, `${name}: no attrs`);
    assert.equal(sanitizeMobilePushDeliveryEvent(event(name, { transport: "fcm" })), null, `${name}: missing delivery_id`);
    assert.equal(sanitizeMobilePushDeliveryEvent(event(name, { delivery_id: "" })), null, `${name}: empty delivery_id`);
    assert.equal(sanitizeMobilePushDeliveryEvent(event(name, { delivery_id: "secret-message-text" })), null, `${name}: arbitrary string`);
    assert.equal(sanitizeMobilePushDeliveryEvent(event(name, { delivery_id: 42 })), null, `${name}: number`);
  }
});

test("closed-set enums clamp unknown values and drop invalid typed or off-schema fields", () => {
  const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.presented", {
    delivery_id: VALID_UUID,
    transport: "carrier_pigeon",
    manufacturer: "Fairphone",
    app_state: "sleeping",
    suppress_reason: "custom_vendor_block",
    open_surface: "system_tray",
    push_category: "dm",
    os_version: "way too long / invalid version string!",
    gms_available: "yes",
    presented: 1,
    dnd_active: null,
    inferred_from_center: "true",
    occurred_at_ms: -5,
    reported_at_ms: 12.5,
    buffer_dropped_count: "3",
    // Unknown free-text / PII-shaped attributes must be stripped by strict allowlist.
    message_preview: "secret message body",
    sender_name: "alice",
    device_token: "fcm-token-123",
    custom_note: "unexpected free text",
  }));
  assert.deepEqual(sanitized?.attrs, {
    delivery_id: VALID_UUID,
    manufacturer: "other",
    suppress_reason: "unknown",
  });
});

test("strict allowlist strips unknown free-text attributes while keeping standard channel metadata", () => {
  const received = sanitizeMobilePushDeliveryEvent(event("mobile.push.received", {
    clientPlatform: "android",
    appVersion: "1.31.0",
    app_build: "13100001",
    delivery_id: VALID_UUID,
    transport: "fcm",
    manufacturer: "huawei",
    os_version: "34",
    app_state: "background",
    gms_available: false,
    occurred_at_ms: 1795680000000,
    reported_at_ms: 1795680001000,
    push_category: "task",
    // Must not pass through:
    unknown_free_text: "should-never-enter-logs",
    channel_name: "#secret",
    presented: true,
    open_surface: "system_tray",
  }));
  assert.deepEqual(received?.attrs, {
    clientPlatform: "android",
    appVersion: "1.31.0",
    app_build: "13100001",
    delivery_id: VALID_UUID,
    transport: "fcm",
    manufacturer: "huawei",
    os_version: "34",
    app_state: "background",
    gms_available: false,
    occurred_at_ms: 1795680000000,
    reported_at_ms: 1795680001000,
    push_category: "task",
  });
});

test("unrelated events strip delivery_id while leaving all other attributes untouched", () => {
  const unrelated = event("slock.web.vitals", { lcp_ms: 800, delivery_id: "arbitrary-smuggled-value" });
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(unrelated)?.attrs, { lcp_ms: 800 });

  const clean = event("slock.web.vitals", { lcp_ms: 800 });
  assert.equal(sanitizeMobilePushDeliveryEvent(clean), clean, "no copy needed when delivery_id absent");
});

test("clock calibration attrs (clock_offset_ms, clock_rtt_ms, clock_source) work across all mobile.push.* families", () => {
  for (const name of ["mobile.push.received", "mobile.push.presented", "mobile.push.opened"]) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event(name, {
      delivery_id: VALID_UUID,
      clock_offset_ms: -4000,
      clock_rtt_ms: 120,
      clock_source: " SERVER_TIME ",
    }));
    assert.deepEqual(sanitized?.attrs, {
      delivery_id: VALID_UUID,
      clock_offset_ms: -4000,
      clock_rtt_ms: 120,
      clock_source: "server_time",
    }, name);
  }
});

test("clock_offset_ms accepts positive, negative, zero, and exact ±24h boundaries", () => {
  for (const [input, expected] of [
    [1250, 1250],
    [-4000, -4000],
    [0, 0],
    [-0, 0],
    [-86_400_000, -86_400_000],
    [86_400_000, 86_400_000],
  ] as const) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.received", {
      delivery_id: VALID_UUID,
      clock_offset_ms: input,
    }));
    assert.deepEqual(sanitized?.attrs, {
      delivery_id: VALID_UUID,
      clock_offset_ms: expected,
    }, `clock_offset_ms=${String(input)}`);
  }
});

test("clock_offset_ms drops out-of-range values without clamping and drops non-integers", () => {
  for (const invalid of [
    -86_400_001,
    86_400_001,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
    12.5,
    -0.5,
    NaN,
    Infinity,
    -Infinity,
    "-4000",
    "0",
    null,
    true,
  ]) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.received", {
      delivery_id: VALID_UUID,
      clock_offset_ms: invalid,
    }));
    assert.deepEqual(sanitized?.attrs, { delivery_id: VALID_UUID }, `clock_offset_ms=${String(invalid)}`);
    assert.equal("clock_offset_ms" in (sanitized?.attrs ?? {}), false, `must omit clock_offset_ms=${String(invalid)}`);
  }
});

test("clock_rtt_ms accepts non-negative safe integers and drops negative, float, and non-numeric values", () => {
  for (const valid of [0, 120]) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.presented", {
      delivery_id: VALID_UUID,
      clock_rtt_ms: valid,
    }));
    assert.deepEqual(sanitized?.attrs, {
      delivery_id: VALID_UUID,
      clock_rtt_ms: valid,
    }, `clock_rtt_ms=${valid}`);
  }
  for (const invalid of [-1, -120, 12.5, "120", NaN, Infinity, -Infinity, null, false]) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.presented", {
      delivery_id: VALID_UUID,
      clock_rtt_ms: invalid,
    }));
    assert.deepEqual(sanitized?.attrs, { delivery_id: VALID_UUID }, `clock_rtt_ms=${String(invalid)}`);
    assert.equal("clock_rtt_ms" in (sanitized?.attrs ?? {}), false);
  }
});

test("clock_source accepts closed enum (case-insensitive trimmed) and drops unknown values without fallback", () => {
  for (const [input, expected] of [
    ["server_time", "server_time"],
    ["http_date", "http_date"],
    [" SERVER_TIME ", "server_time"],
    [" Http_Date\t", "http_date"],
  ] as const) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.opened", {
      delivery_id: VALID_UUID,
      clock_source: input,
    }));
    assert.deepEqual(sanitized?.attrs, {
      delivery_id: VALID_UUID,
      clock_source: expected,
    }, `clock_source=${JSON.stringify(input)}`);
  }
  for (const invalid of ["ntp", "other", "", "   ", 123, null, true]) {
    const sanitized = sanitizeMobilePushDeliveryEvent(event("mobile.push.opened", {
      delivery_id: VALID_UUID,
      clock_source: invalid,
    }));
    assert.deepEqual(sanitized?.attrs, { delivery_id: VALID_UUID }, `clock_source=${JSON.stringify(invalid)}`);
    assert.equal("clock_source" in (sanitized?.attrs ?? {}), false);
  }
});

test("mobile.badge.reconciled is admitted without delivery_id under a strict allowlist (#proj-o11y:#55)", () => {
  const reconciled = sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", {
    clientPlatform: "ios",
    appVersion: "1.32.0",
    os_version: "18.2",
    app_state: "foreground",
    icon_badge_before: 7,
    activity_total: 2,
    delta: 5,
    last_badge_source: "Retract",
    last_badge_age_ms: 3_600_000,
    launch: "warm",
    sync_ok: true,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680000456,
    conversation_name: "secret plans",
    delivery_id: "arbitrary-smuggled-value",
  }));
  assert.ok(reconciled, "no delivery_id is required");
  assert.deepEqual(reconciled.attrs, {
    clientPlatform: "ios",
    appVersion: "1.32.0",
    os_version: "18.2",
    app_state: "foreground",
    icon_badge_before: 7,
    activity_total: 2,
    last_badge_age_ms: 3_600_000,
    occurred_at_ms: 1795680000123,
    reported_at_ms: 1795680000456,
    delta: 5,
    last_badge_source: "retract",
    launch: "warm",
    sync_ok: true,
  });

  // delta is signed (the icon can be below the in-app total); counts are non-negative; enums are closed.
  const odd = sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", {
    icon_badge_before: -1,
    activity_total: 1.5,
    delta: -3,
    last_badge_source: "push",
    launch: "hot",
    sync_ok: "yes",
  }));
  assert.deepEqual(odd?.attrs, { delta: -3 });
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { delta: 2_000_000 }))?.attrs, {});
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled"))?.attrs, {});
});

test("mobile.badge.reconciled keeps the badge SSOT step 1 fields (#proj-notification:#9 §8)", () => {
  const fields = {
    applied_computed_at: 1795680000000,
    server_computed_at: 1795680001500,
    version_gap_ms: 1500,
    last_written_badge: 4,
    ms_since_last_push: 90_000,
    stale_dropped_alert: 1,
    stale_dropped_sync: 0,
    stale_dropped_retract: 2,
    stale_dropped_realtime: 0,
    stale_dropped_http: 3,
    snapshot_read_seq: 120,
    local_read_seq: 121,
    read_seq_behind_servers: 1,
    held_servers: 1,
    hold_expired: 0,
    hold_expired_age_ms: 30_000,
    read_seq_regressed: 0,
    holds_released_by_snapshot: 2,
    read_seq_headers_seen: 0,
    snapshot_read_seq_max: 130,
    active_in_snapshot: false,
  };
  const kept = sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { ...fields, last_badge_source: "Realtime" }));
  assert.deepEqual(kept?.attrs, { ...fields, last_badge_source: "realtime" });
  assert.equal(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { last_badge_source: "http" }))?.attrs?.last_badge_source, "http");

  // version_gap_ms is signed and bounded to a day; the counts stay non-negative ints.
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { version_gap_ms: -2500 }))?.attrs, { version_gap_ms: -2500 });
  for (const edge of [86_400_000, -86_400_000]) {
    assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { version_gap_ms: edge }))?.attrs, { version_gap_ms: edge });
  }
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", { version_gap_ms: -86_400_001 }))?.attrs, {});
  assert.deepEqual(sanitizeMobilePushDeliveryEvent(event("mobile.badge.reconciled", {
    version_gap_ms: 86_400_001,
    hold_expired: -1,
    snapshot_read_seq: 1.5,
    stale_dropped_http: "3",
    holds_released_by_snapshot: -1,
    snapshot_read_seq_max: "130",
    active_in_snapshot: "true",
  }))?.attrs, {});
});

test("mobile.push.opened keeps the landing / badge attrs (ints non-negative, bools typed)", () => {
  const opened = sanitizeMobilePushDeliveryEvent(event("mobile.push.opened", {
    delivery_id: VALID_UUID,
    landing_unread: 0,
    landing_load_ok: true,
    push_age_ms: 42_000,
    read_before_open: false,
    badge_at_open: 3,
  }));
  assert.deepEqual(opened?.attrs, {
    delivery_id: VALID_UUID,
    landing_unread: 0,
    push_age_ms: 42_000,
    badge_at_open: 3,
    landing_load_ok: true,
    read_before_open: false,
  });
  const invalid = sanitizeMobilePushDeliveryEvent(event("mobile.push.opened", {
    delivery_id: VALID_UUID,
    landing_unread: -1,
    landing_load_ok: "true",
    push_age_ms: 1.5,
    read_before_open: 1,
    badge_at_open: "3",
  }));
  assert.deepEqual(invalid?.attrs, { delivery_id: VALID_UUID });
  // The landing attrs never appear on the other mobile.push.* families.
  const received = sanitizeMobilePushDeliveryEvent(event("mobile.push.received", { delivery_id: VALID_UUID, landing_unread: 2, badge_at_open: 1 }));
  assert.deepEqual(received?.attrs, { delivery_id: VALID_UUID });
});
