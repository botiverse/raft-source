import assert from "node:assert/strict";
import type { LocalEventRecord, LocalTraceRecord } from "./otlp";
import {
  sanitizeDesktopBootLaunchEventAttrs,
  sanitizeDesktopBootLaunchSpanAttrs,
} from "./desktopBootLaunchAttrs";

const LAUNCH_ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

function event(name: string, attrs?: Record<string, unknown>): LocalEventRecord {
  return {
    type: "event",
    schema_version: 1,
    name,
    surface: "web",
    time: "2026-11-26T02:00:00.000Z",
    ...(attrs ? { attrs: attrs as LocalEventRecord["attrs"] } : {}),
  };
}

function span(name: string, attrs?: Record<string, unknown>): LocalTraceRecord {
  return {
    type: "span",
    schema_version: 1,
    trace_id: "11111111111111111111111111111111",
    span_id: "2222222222222222",
    name,
    surface: "web",
    kind: "client",
    status: "ok",
    start_time: "2026-11-26T02:00:00.000Z",
    end_time: "2026-11-26T02:00:00.100Z",
    ...(attrs ? { attrs: attrs as LocalTraceRecord["attrs"] } : {}),
  };
}

test("valid v4 UUID launch_id and 0..1e6 integer window_seq pass through on boot_timing and web.http.client", () => {
  const boot = event("slock.web.boot_timing", { landing: "channel", launch_id: LAUNCH_ID, window_seq: 0 });
  assert.deepEqual(sanitizeDesktopBootLaunchEventAttrs(boot), boot);

  const http = span("web.http.client", { "http.route": "/api/auth/refresh", launch_id: LAUNCH_ID, window_seq: 12 });
  assert.deepEqual(sanitizeDesktopBootLaunchSpanAttrs(http), http);
});

test("ill-shaped or unpaired launch_id / window_seq are dropped together while keeping the record", () => {
  for (const bad of [
    { launch_id: LAUNCH_ID }, // missing window_seq
    { window_seq: 0 }, // missing launch_id
    { launch_id: "3f2b8c1e-9a4d-1e6f-8b7a-1c2d3e4f5a6b", window_seq: 0 }, // v1 UUID, not v4
    { launch_id: LAUNCH_ID.toUpperCase(), window_seq: 0 }, // uppercase
    { launch_id: "user@example.com", window_seq: 0 },
    { launch_id: LAUNCH_ID, window_seq: -1 },
    { launch_id: LAUNCH_ID, window_seq: 1.5 },
    { launch_id: LAUNCH_ID, window_seq: 1_000_001 },
    { launch_id: LAUNCH_ID, window_seq: "0" },
  ]) {
    const outEvent = sanitizeDesktopBootLaunchEventAttrs(event("slock.web.boot_timing", { landing: "channel", ...bad }));
    assert.deepEqual(outEvent.attrs, { landing: "channel" }, JSON.stringify(bad));

    const outSpan = sanitizeDesktopBootLaunchSpanAttrs(span("web.http.client", { method: "POST", ...bad }));
    assert.deepEqual(outSpan.attrs, { method: "POST" }, JSON.stringify(bad));
  }
});

test("launch_id and window_seq are stripped from unrelated web events/spans, while agent_activity launch_id stays intact", () => {
  const vitals = sanitizeDesktopBootLaunchEventAttrs(event("slock.web.vitals", { lcp_ms: 800, launch_id: LAUNCH_ID, window_seq: 0 }));
  assert.deepEqual(vitals.attrs, { lcp_ms: 800 });

  const viewSwitch = sanitizeDesktopBootLaunchSpanAttrs(span("web.view.switch", { target: "channel", launch_id: LAUNCH_ID, window_seq: 0 }));
  assert.deepEqual(viewSwitch.attrs, { target: "channel" });

  // Agent activity keeps its own daemon launch_id (handled by webAgentActivityJoinKeys), while window_seq is still stripped
  const activity = sanitizeDesktopBootLaunchEventAttrs(
    event("slock.agent_activity.socket_received", { launch_id: LAUNCH_ID, client_seq: 5, window_seq: 0 }),
  );
  assert.deepEqual(activity.attrs, { launch_id: LAUNCH_ID, client_seq: 5 });
});

test("desktop.update.applied keeps a valid launch_id alone; an ill-shaped one and any window_seq are dropped", () => {
  const applied = event("desktop.update.applied", { to_version: "1.2.0", click_to_relaunch_ms: 9000, launch_id: LAUNCH_ID });
  assert.deepEqual(sanitizeDesktopBootLaunchEventAttrs(applied), applied);

  const withSeq = sanitizeDesktopBootLaunchEventAttrs(event("desktop.update.applied", { to_version: "1.2.0", launch_id: LAUNCH_ID, window_seq: 0 }));
  assert.deepEqual(withSeq.attrs, { to_version: "1.2.0", launch_id: LAUNCH_ID });

  for (const bad of ["user@example.com", LAUNCH_ID.toUpperCase(), "3f2b8c1e-9a4d-1e6f-8b7a-1c2d3e4f5a6b", 42]) {
    const out = sanitizeDesktopBootLaunchEventAttrs(event("desktop.update.applied", { to_version: "1.2.0", launch_id: bad }));
    assert.deepEqual(out.attrs, { to_version: "1.2.0" }, String(bad));
  }

  // Only the applied record: the other update families still lose it.
  const install = sanitizeDesktopBootLaunchEventAttrs(event("desktop.update.install", { outcome: "launched", launch_id: LAUNCH_ID }));
  assert.deepEqual(install.attrs, { outcome: "launched" });
});
