// Generated views (docs/contracts/message-gen-ui.md), the pure parts of the
// web's side: which stored metadata is drawn as a view, which link addresses
// Raft opens for a view, and how a <Chart>'s props (an agent's) are read.
import assert from "node:assert/strict";
import { MESSAGE_UI_FIXTURE } from "./fixtures/messageUiFixture";
import { CHART_LIMITS, CHART_SIGNATURE, chartTicks, readChartProps } from "../src/components/message/messageUi/chartContract";
import { messageUiLinkHref, snapshotLinks } from "../src/components/message/messageUi/messageUiLinks";
import { readMessageUi } from "../src/components/message/messageUi/messageUiRead";

test("a stored view this client draws is read as a view, by the same object each time", () => {
  const read = readMessageUi(MESSAGE_UI_FIXTURE);
  assert.deepEqual(read, { kind: "view", metadata: MESSAGE_UI_FIXTURE });
  assert.equal(readMessageUi(MESSAGE_UI_FIXTURE), read);
});

test("other kinds of metadata, and none, are not a view", () => {
  for (const other of [null, undefined, "message-ui", 1, {}, { kind: "message-card", card: {} }, { kind: "action-card" }]) {
    assert.equal(readMessageUi(other), null);
  }
});

test("a newer version, a shape this client can't read, or another registry is a view it can't draw", () => {
  assert.deepEqual(readMessageUi({ ...MESSAGE_UI_FIXTURE, version: 2 }), { kind: "unsupported" });
  assert.deepEqual(readMessageUi({ ...MESSAGE_UI_FIXTURE, registryVersion: "raft-message-ui@2" }), { kind: "unsupported" });
  assert.deepEqual(readMessageUi({ kind: "message-ui", version: 1 }), { kind: "unsupported" });
  assert.deepEqual(readMessageUi({ ...MESSAGE_UI_FIXTURE, snapshot: null }), { kind: "unsupported" });
});

test("only an absolute https address with no credentials is a link Raft opens for a view", () => {
  assert.equal(messageUiLinkHref("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  for (const refused of ["http://example.com/", "javascript:alert(1)", "//example.com", "/settings", "#top", "mailto:a@example.com", "https://user:pw@example.com/", "", null, 3]) {
    assert.equal(messageUiLinkHref(refused), null, String(refused));
  }
});

test("a snapshot's links are read in the order they are drawn, never from under a host component", () => {
  assert.deepEqual(snapshotLinks(MESSAGE_UI_FIXTURE.snapshot.root), ["https://example.com/report?q=1"]);
  assert.deepEqual(
    snapshotLinks({
      tag: "div",
      children: [
        "text",
        { tag: "a", props: { href: "http://example.com/" }, children: ["plain http"] },
        { tag: "p", children: [{ tag: "a", props: { href: "https://example.com/two" } }] },
        { tag: "Chart", children: [{ tag: "a", props: { href: "https://example.com/hidden" } }] },
        { tag: "a" },
      ],
    }),
    ["", "https://example.com/two", ""],
  );
});

const DATA = [{ day: "Mon", web: 3, app: 1 }, { day: "Tue", web: 5, app: "2" }, { day: "Wed", web: null }];

test("a chart's props are read into labels and one series of numbers per key", () => {
  const read = readChartProps({ type: "line", data: DATA, x: "day", y: ["web", "app"], title: " Signups ", height: 9999, format: "compact" });
  assert.ok(read.ok);
  assert.deepEqual(read.spec.labels, ["Mon", "Tue", "Wed"]);
  assert.deepEqual(read.spec.series, [{ key: "web", values: [3, 5, null] }, { key: "app", values: [1, 2, null] }]);
  assert.equal(read.spec.title, "Signups");
  assert.equal(read.spec.height, CHART_LIMITS.maxHeight, "the height is clamped");
  assert.equal(read.spec.format, "compact");
  const single = readChartProps({ type: "bar", data: DATA, x: "day", y: "web", height: 1, stacked: true, format: "nope" });
  assert.ok(single.ok);
  assert.equal(single.spec.height, CHART_LIMITS.minHeight);
  assert.equal(single.spec.stacked, false, "one series has nothing to stack");
  assert.equal(single.spec.format, "number");
});

test("props a chart can't be drawn from say why, and never throw", () => {
  const reasons = [
    readChartProps(null),
    readChartProps({ type: "pie", data: DATA, x: "day", y: "web" }),
    readChartProps({ type: "bar", data: [], x: "day", y: "web" }),
    readChartProps({ type: "bar", data: "rows", x: "day", y: "web" }),
    readChartProps({ type: "bar", data: [1, 2], x: "day", y: "web" }),
    readChartProps({ type: "bar", data: DATA, y: "web" }),
    readChartProps({ type: "bar", data: DATA, x: "day", y: [] }),
    readChartProps({ type: "bar", data: DATA, x: "day", y: ["web", "web"] }),
    readChartProps({ type: "bar", data: DATA, x: "day", y: ["a", "b", "c", "d", "e", "f", "g"] }),
    readChartProps({ type: "bar", data: DATA, x: "day", y: "missing" }),
    readChartProps({ type: "bar", data: DATA, x: "day", y: "__proto__" }),
    readChartProps({ type: "area", data: [{ day: "Mon", a: 1, b: -1 }], x: "day", y: ["a", "b"], stacked: true }),
  ];
  for (const read of reasons) {
    assert.equal(read.ok, false);
    assert.ok(!read.ok && read.reason.length > 0);
  }
});

test("a chart draws at most 500 rows and remembers how many it was given", () => {
  const rows = Array.from({ length: CHART_LIMITS.maxRows + 40 }, (_, index) => ({ n: index, v: index }));
  const read = readChartProps({ type: "line", data: rows, x: "n", y: "v" });
  assert.ok(read.ok);
  assert.equal(read.spec.labels.length, CHART_LIMITS.maxRows);
  assert.equal(read.spec.totalRows, CHART_LIMITS.maxRows + 40);
});

test("axis values are round and cover the data", () => {
  assert.deepEqual(chartTicks(0, 5), [0, 2, 4, 6]);
  assert.deepEqual(chartTicks(0, 1), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(chartTicks(-30, 70), [-50, -25, 0, 25, 50, 75]);
  assert.deepEqual(chartTicks(3, 3), [3]);
});

test("the signature an agent reads names every prop", () => {
  for (const prop of ["type", "data", "x", "y", "title", "height", "stacked", "yLabel", "format"]) {
    assert.ok(new RegExp(`(^|, )${prop}\\??:`).test(CHART_SIGNATURE), prop);
  }
});
