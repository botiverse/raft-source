import assert from "node:assert/strict";
import type { LocalEventRecord } from "./otlp";
import { sanitizeDesktopUpdateAttemptIdAttr } from "./desktopUpdateAttemptId";

function event(name: string, attrs: Record<string, unknown>): LocalEventRecord {
  return { type: "event", schema_version: 1, name, surface: "web", time: "2026-11-24T08:00:00.000Z", attrs: attrs as LocalEventRecord["attrs"] };
}

test("a 16-hex attempt_id on install and applied passes through unchanged", () => {
  for (const name of ["desktop.update.install", "desktop.update.applied", "desktop.update.swap"]) {
    const record = event(name, { attempt_id: "0123456789abcdef", outcome: "launched" });
    assert.equal(sanitizeDesktopUpdateAttemptIdAttr(record), record);
  }
});

test("an ill-shaped attempt_id is dropped; the event and its other attributes stay", () => {
  for (const id of ["C:\\Users\\alice", "0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "", 7, null, true]) {
    const out = sanitizeDesktopUpdateAttemptIdAttr(event("desktop.update.install", { attempt_id: id, outcome: "launched" }));
    assert.equal(out.name, "desktop.update.install");
    assert.deepEqual(out.attrs, { outcome: "launched" }, String(id));
  }
});

test("attempt_id on another desktop.update family is dropped; events outside desktop.update.* are not checked", () => {
  const check = sanitizeDesktopUpdateAttemptIdAttr(event("desktop.update.check", { attempt_id: "0123456789abcdef", outcome: "none" }));
  assert.deepEqual(check.attrs, { outcome: "none" });
  const other = event("web.page.visible", { attempt_id: "anything" });
  assert.equal(sanitizeDesktopUpdateAttemptIdAttr(other), other);
  const noAttrs: LocalEventRecord = { type: "event", schema_version: 1, name: "desktop.update.install", surface: "web", time: "t" };
  assert.equal(sanitizeDesktopUpdateAttemptIdAttr(noAttrs), noAttrs);
});
