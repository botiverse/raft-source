import assert from "node:assert/strict";
import {
  handshakeStopExempt,
  handshakeStopOutcome,
  listedVersionRefusedAt,
  readStopRefusedAfterMs,
  stoppedRefusedMachine,
  supportedHandshakeComputerVersion,
} from "./computerHandshakeStop";
import { refusedComputerVersionOf } from "./computerVersionFloorService";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-05T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * DAY_MS);

test("N: COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS, default 7 days; a value that is not a positive number keeps the default", () => {
  assert.equal(readStopRefusedAfterMs({}), 7 * DAY_MS);
  assert.equal(readStopRefusedAfterMs({ COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS: "14" }), 14 * DAY_MS);
  for (const bad of ["0", "-3", "soon", ""]) assert.equal(readStopRefusedAfterMs({ COMPUTER_VERSION_STOP_REFUSED_AFTER_DAYS: bad }), 7 * DAY_MS, bad);
});

test("stopped: refused with a refused version and no heartbeat (or creation) within N", () => {
  const base = { versionRefusedAt: ago(0), computerVersion: "1.0.40", lastHeartbeat: ago(8), createdAt: ago(30) };
  assert.equal(stoppedRefusedMachine(base, NOW, 7 * DAY_MS), true);
  assert.equal(stoppedRefusedMachine({ ...base, computerVersion: null }, NOW, 7 * DAY_MS), true, "no version counts as refused");
  assert.equal(stoppedRefusedMachine({ ...base, versionRefusedAt: null }, NOW, 7 * DAY_MS), false, "not refused");
  assert.equal(stoppedRefusedMachine({ ...base, computerVersion: "1.0.53" }, NOW, 7 * DAY_MS), false, "its stored version is supported");
  assert.equal(stoppedRefusedMachine({ ...base, lastHeartbeat: ago(6) }, NOW, 7 * DAY_MS), false, "accepted within N");
  assert.equal(stoppedRefusedMachine({ ...base, lastHeartbeat: null, createdAt: ago(3) }, NOW, 7 * DAY_MS), false, "created within N");
  assert.equal(stoppedRefusedMachine({ ...base, lastHeartbeat: null }, NOW, 7 * DAY_MS), true, "never heartbeat, created long ago");
});

test("version header: SemVer at or above the built-in floor only", () => {
  assert.equal(supportedHandshakeComputerVersion("1.54.0"), "1.54.0");
  assert.equal(supportedHandshakeComputerVersion(" 1.0.53 "), "1.0.53");
  assert.equal(supportedHandshakeComputerVersion(["1.54.0", "1.0.1"]), "1.54.0");
  for (const value of [undefined, "", "1.0.52", "latest", "1.54"]) assert.equal(supportedHandshakeComputerVersion(value), null, String(value));
});

test("outcome label: Computer key, else the daemon generation from the row's daemon version; 0.x and unknown are exempt", () => {
  assert.equal(handshakeStopOutcome("computer", "0.72.12"), "computer_key");
  assert.equal(handshakeStopOutcome("legacy_machine", "1.0.17"), "legacy_daemon_1x");
  assert.equal(handshakeStopOutcome("legacy_machine", "0.72.12"), "exempt_daemon_0x");
  assert.equal(handshakeStopOutcome("legacy_machine", null), "exempt_daemon_unknown");
  assert.equal(handshakeStopOutcome("legacy_machine", "dev"), "exempt_daemon_unknown");
  assert.equal(handshakeStopExempt("exempt_daemon_0x"), true);
  assert.equal(handshakeStopExempt("exempt_daemon_unknown"), true);
  assert.equal(handshakeStopExempt("legacy_daemon_1x"), false);
  assert.equal(handshakeStopExempt("computer_key"), false);
});

test("machine list: a stopped machine's refusal is listed as now while the flag is on, so the reinstall notice stays", () => {
  const stopped = { versionRefusedAt: ago(30), computerVersion: "1.0.40", lastHeartbeat: ago(40), createdAt: ago(60) };
  const on = { enabled: true, afterMs: 7 * DAY_MS };
  const listed = listedVersionRefusedAt("offline", stopped, NOW, on);
  assert.equal(listed?.getTime(), NOW);
  assert.equal(refusedComputerVersionOf("offline", { ...stopped, versionRefusedAt: listed }, NOW), "1.0.40", "the notice names the refused version");
  assert.equal(refusedComputerVersionOf("offline", stopped, NOW), null, "the stored refusal alone is past the 7-day window");
  assert.equal(listedVersionRefusedAt("offline", { ...stopped, computerVersion: null }, NOW, on)?.getTime(), NOW, "refused with no version");

  assert.equal(listedVersionRefusedAt("offline", stopped, NOW, { ...on, enabled: false }), stopped.versionRefusedAt, "flag off: stored");
  assert.equal(listedVersionRefusedAt("offline", { ...stopped, lastHeartbeat: ago(1) }, NOW, on), stopped.versionRefusedAt, "not stopped: stored");
  assert.equal(listedVersionRefusedAt("offline", { ...stopped, computerVersion: "1.0.60" }, NOW, on), stopped.versionRefusedAt, "a supported stored version: stored");
  assert.equal(listedVersionRefusedAt("offline", { ...stopped, versionRefusedAt: null }, NOW, on), null, "never refused (or cleared by a supported ready)");
  assert.equal(listedVersionRefusedAt("online", stopped, NOW, on), stopped.versionRefusedAt, "online: stored");
});
