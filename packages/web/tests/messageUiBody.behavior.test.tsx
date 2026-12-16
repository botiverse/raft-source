// A message's generated view on the web (docs/contracts/message-gen-ui.md).
// The screen is the safeguard: what an agent wrote is drawn in a page signed
// in as the reader, so these hold what keeps it apart from Raft's own UI:
// - the frame's line (who generated the view) is outside the view's box;
// - the first paint is the stored snapshot, with no sandbox loaded;
// - a link in a view never navigates: it goes to the app's one link decision,
//   https only, and says where it goes;
// - a view that can't be drawn is one muted line, never a broken row;
// - with message_gen_ui_v0 off nothing is drawn and the view's chunk is not
//   asked for; turning it off takes a view on screen away.
import assert from "node:assert/strict";
import { afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MESSAGE_GEN_UI_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { MessageUiMetadata } from "@botiverse/raft-shared";
import "./helpers/installResizeObserver";
import { renderWithIntl } from "./helpers/intl";
import { MESSAGE_UI_FIXTURE } from "./fixtures/messageUiFixture";
import { MessageUiBody } from "../src/components/message/messageUi/MessageUiBody";
import type { MessageUiBodyProps } from "../src/components/message/messageUi/MessageUiBody";
import { MessageUiChart } from "../src/components/message/messageUi/MessageUiChart";
import { MessageUiSlot } from "../src/components/message/messageUi/MessageUiSlot";
import { __resetMessageUiPrefetchForTest } from "../src/components/message/messageUi/messageUiPrefetch";
import { __resetDeferredUiForTest, fetchDeferredUi } from "../src/boot/deferredUi";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { registerPageOpenDecision } from "../src/workspace/openObject";

const chunk = vi.hoisted(() => ({ requests: 0 }));
vi.mock("../src/components/message/messageUi/messageUiBodyChunk", () => ({
  loadMessageUiBody: async () => {
    chunk.requests += 1;
    return { default: (await import("../src/components/message/messageUi/MessageUiBody")).MessageUiBody };
  },
}));

const LINK = "https://example.com/report?q=1";
const SERVER = { id: "server-1", slug: "team", name: "Team", role: "member", plan: "pro" };

let decided: { url: string | undefined; button: number | null; marked: boolean }[] = [];
let take = true;
let unregister = () => {};
let opened: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  decided = [];
  take = true;
  chunk.requests = 0;
  // The app's one link decision (pageLinkOpener in the app): here, a record of what it was asked.
  unregister = registerPageOpenDecision((ref, opts) => {
    const trigger = opts.trigger && "button" in opts.trigger ? opts.trigger.button : null;
    decided.push({ url: ref.url, button: trigger, marked: opts.triggerEl?.hasAttribute("data-web-link") === true });
    return take;
  });
  opened = vi.spyOn(window, "open").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  unregister();
  vi.restoreAllMocks();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  __resetMessageUiPrefetchForTest();
  __resetDeferredUiForTest();
});

function body(props: Partial<MessageUiBodyProps> = {}) {
  const loadCore = vi.fn(() => import("@sprout-build/core"));
  const view = renderWithIntl(
    <MessageUiBody messageId="message-1" metadata={MESSAGE_UI_FIXTURE} agentName="Tenny" viewerId="user-1" loadCore={loadCore as MessageUiBodyProps["loadCore"]} {...props} />,
  );
  return { ...view, loadCore };
}

test("the first paint is the stored snapshot in Raft's frame, with no sandbox; the frame's line is outside the view's box", () => {
  const { container, loadCore } = body();
  const frame = container.querySelector("[data-message-ui-frame]");
  const label = container.querySelector("[data-message-ui-frame-label]");
  const box = container.querySelector("[data-sprout-content]");
  assert.ok(frame && label && box && frame.contains(box));
  assert.match(label.textContent ?? "", /^Generated view.*by Tenny/);
  assert.ok(label.closest("[data-sprout-content]") === null, "the line is not inside the view's box");
  assert.ok(!box.contains(label) && (label.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0, "and comes before it");
  // The snapshot's content, the registered chart included.
  assert.equal(box.querySelector("h3")?.textContent, "Weekly signups");
  assert.equal(box.querySelector("button")?.textContent, "Count 1");
  assert.equal(box.querySelectorAll('[data-chart-mark="bar"]').length, 4);
  assert.equal(loadCore.mock.calls.length, 0, "no sandbox before the reader interacts");
  // Sprout's own frame draws no second label.
  assert.ok(container.querySelector("[data-sprout-frame-label]") === null);
});

test("a link in a view goes to the app's link decision with its https address, says where it goes, and never navigates", () => {
  const { container, loadCore } = body();
  const link = Array.from(container.querySelectorAll("[data-sprout-content] a")).find((anchor) => anchor.textContent === "Full report");
  assert.ok(link);
  assert.equal(link.getAttribute("title"), LINK, "the destination is on the link");
  const before = window.location.href;

  assert.equal(fireEvent.click(link), false, "the click's default is prevented");
  assert.deepEqual(decided, [{ url: LINK, button: 0, marked: true }]);
  assert.equal(opened.mock.calls.length, 0, "the app took it: nothing else opens");

  // Where the app leaves a content link to its own new tab: a new tab without opener, as that anchor opens.
  take = false;
  fireEvent.keyDown(link, { key: "Enter" });
  assert.equal(decided.length, 2);
  assert.deepEqual(opened.mock.calls, [[LINK, "_blank", "noopener,noreferrer"]]);
  assert.equal(window.location.href, before);
  assert.equal(loadCore.mock.calls.length, 0, "a link needs no sandbox");
});

test("a link that is not https opens nothing", () => {
  const metadata = structuredClone(MESSAGE_UI_FIXTURE) as MessageUiMetadata;
  const anchor = (metadata.snapshot.root.children as { tag?: string; props?: Record<string, unknown> }[]).find((node) => node.tag === "a");
  assert.ok(anchor?.props);
  anchor.props.href = "http://example.com/plain";
  const { container } = body({ metadata });
  const link = Array.from(container.querySelectorAll("[data-sprout-content] a")).find((one) => one.textContent === "Full report");
  assert.ok(link);
  fireEvent.click(link);
  assert.equal(link.getAttribute("title"), null);
  assert.deepEqual(decided, []);
  assert.equal(opened.mock.calls.length, 0);
});

test("the sandbox starts when the reader interacts, and a link it draws still goes to the app's link decision", async () => {
  const { container, loadCore } = body();
  const button = container.querySelector("[data-sprout-content] button");
  assert.ok(button);
  fireEvent.click(button);
  await waitFor(() => assert.equal(loadCore.mock.calls.length, 1));
  await waitFor(() => assert.equal(container.querySelector("[data-sprout-content] button")?.textContent, "Count 2"), { timeout: 15_000 });

  const link = Array.from(container.querySelectorAll("[data-sprout-content] a")).find((anchor) => anchor.textContent === "Full report");
  assert.ok(link);
  await waitFor(() => assert.equal(link.getAttribute("href"), LINK));
  assert.equal(link.getAttribute("title"), LINK);
  assert.equal(link.hasAttribute("data-message-ui-link"), false, "Sprout's own link now");
  assert.equal(fireEvent.click(link), false);
  assert.deepEqual(decided, [{ url: LINK, button: 0, marked: true }]);
  assert.equal(opened.mock.calls.length, 0);
}, 30_000);

// Each view has its own sandbox, whatever its stored snapshot says: ids that
// look like another view's scope (Sprout 0.0.1 picked the sandbox by them) do
// not put two messages in one sandbox.
test.each([
  ["as the Server stored them", MESSAGE_UI_FIXTURE],
  [
    "with ids that look like another view's scope",
    {
      ...MESSAGE_UI_FIXTURE,
      snapshot: { ...MESSAGE_UI_FIXTURE.snapshot, root: { ...MESSAGE_UI_FIXTURE.snapshot.root, props: { ...MESSAGE_UI_FIXTURE.snapshot.root.props, id: "spv2_1_x" } } },
    } as MessageUiMetadata,
  ],
])("two views on one page keep their own state, %s", async (_name, metadata) => {
  const hostile = metadata !== MESSAGE_UI_FIXTURE;
  const loadCore = vi.fn(() => import("@sprout-build/core"));
  const { container } = renderWithIntl(
    <>
      {["message-1", "message-2"].map((id) => (
        <div key={id} data-view={id}>
          <MessageUiBody messageId={id} metadata={metadata} agentName="Tenny" viewerId="user-1" loadCore={loadCore as MessageUiBodyProps["loadCore"]} />
        </div>
      ))}
    </>,
  );
  const count = (id: string) => container.querySelector(`[data-view="${id}"] [data-sprout-content] button`)?.textContent;
  const view = (id: string) => container.querySelector(`[data-view="${id}"] [data-sprout-content]`);
  const press = (id: string) => {
    const button = view(id)?.querySelector("button");
    assert.ok(button);
    fireEvent.click(button);
  };
  // The first press starts the view's sandbox. It counts where the sandbox draws what the snapshot shows; where
  // it does not (the changed id), Sprout drops the press and says the view changed.
  const start = async (id: string) => {
    press(id);
    await waitFor(
      () => {
        if (hostile) assert.match(view(id)?.closest("[data-sprout-frame]")?.textContent ?? "", /just updated/);
        else assert.equal(count(id), "Count 2");
      },
      { timeout: 15_000 },
    );
  };
  const bump = async (id: string) => {
    const before = count(id);
    assert.ok(before);
    press(id);
    await waitFor(() => assert.equal(count(id), `Count ${Number(before.slice("Count ".length)) + 1}`), { timeout: 15_000 });
    return count(id);
  };

  await start("message-1");
  const first = await bump("message-1");
  assert.equal(count("message-2"), "Count 1", "the other view is untouched");

  await start("message-2");
  const second = await bump("message-2");
  assert.equal(second, hostile ? "Count 2" : "Count 3", "and counts from its own state");
  assert.equal(count("message-1"), first);

  // The first is still alive after the second started.
  assert.equal(await bump("message-1"), hostile ? "Count 3" : "Count 4");
  assert.equal(count("message-2"), second);
}, 90_000);

test("View source shows the view's source as read-only text", async () => {
  const { container } = body();
  const button = container.querySelector<HTMLButtonElement>("[data-message-ui-view-source]");
  assert.ok(button);
  assert.equal(button.textContent, "View source");
  fireEvent.click(button);
  await waitFor(() => assert.ok(document.querySelector("[data-message-ui-source-dialog] pre")));
  assert.equal(document.querySelector("[data-message-ui-source-dialog] pre")?.textContent, MESSAGE_UI_FIXTURE.source);
  assert.ok(document.querySelector("[data-message-ui-source-dialog] textarea, [data-message-ui-source-dialog] [contenteditable]") === null);
});

test("a view Sprout can't draw is one muted line, not a frame and not an error", () => {
  const metadata = structuredClone(MESSAGE_UI_FIXTURE) as MessageUiMetadata;
  (metadata.snapshot.root.children as { tag?: string }[])[1]!.tag = "Unregistered";
  const { container } = body({ metadata });
  assert.ok(container.querySelector("[data-message-ui-frame]") === null);
  assert.equal(container.querySelector('[data-message-ui-notice="failed"]')?.textContent, "This view could not be shown.");
});

test("a view that throws while drawing is the same line", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const metadata = { ...MESSAGE_UI_FIXTURE, snapshot: { ...MESSAGE_UI_FIXTURE.snapshot, get root(): never { throw new Error("broken snapshot"); } } } as unknown as MessageUiMetadata;
  const { container } = body({ metadata });
  assert.equal(container.querySelector('[data-message-ui-notice="failed"]')?.textContent, "This view could not be shown.");
  assert.ok(errors.mock.calls.length > 0);
});

function slot(actionMetadata: unknown = MESSAGE_UI_FIXTURE) {
  return renderWithIntl(<MessageUiSlot messageId="message-1" actionMetadata={actionMetadata} agentName="Tenny" />);
}

test("with the flag off or not answered, nothing is drawn and the view's chunk is not asked for", async () => {
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  const unanswered = slot();
  assert.equal(unanswered.container.innerHTML, "");
  unanswered.unmount();

  setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, false);
  const off = slot();
  await act(async () => {});
  assert.equal(off.container.innerHTML, "");
  assert.equal(chunk.requests, 0);
});

test("with the flag on the view is drawn; turning it off takes it away", async () => {
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, true);
  const { container } = slot();
  // While the view's chunk is coming: the frame and its line, with an empty box where the view will be.
  assert.equal(container.querySelector("[data-message-ui-frame] [data-message-ui-frame-label]")?.textContent?.includes("Generated view"), true);
  assert.ok(container.querySelector("[data-message-ui-frame] [data-message-ui-loading]"));
  await waitFor(() => assert.ok(container.querySelector("[data-message-ui-frame] [data-sprout-content] h3")));
  assert.equal(chunk.requests, 1);
  assert.equal(container.querySelectorAll("[data-message-ui-frame]").length, 1);
  assert.ok(container.querySelector("[data-message-ui-loading]") === null);

  act(() => setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, false));
  assert.equal(container.innerHTML, "");
});

test("after the first screen the view's chunk is fetched for a Server with the flag on, and not for one with it off", async () => {
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, false);
  fetchDeferredUi();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.equal(chunk.requests, 0);

  // The flag turns on (or the reader opens a Server that has it on): fetched then, with no view on screen.
  act(() => setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, true));
  await waitFor(() => assert.equal(chunk.requests, 1));

  // Asked once, however often the flags are read again.
  act(() => setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, true));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.equal(chunk.requests, 1);
});

test("a view from a newer Raft is the reload line, without the view's chunk", async () => {
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, MESSAGE_GEN_UI_FEATURE_FLAG_KEY, true);
  for (const newer of [{ ...MESSAGE_UI_FIXTURE, version: 2 }, { ...MESSAGE_UI_FIXTURE, registryVersion: "raft-message-ui@2" }]) {
    const { container, unmount } = slot(newer);
    await act(async () => {});
    assert.equal(container.querySelector('[data-message-ui-notice="unsupported"]')?.textContent, "This view needs a newer version of Raft. Reload to see it.");
    assert.ok(container.querySelector("[data-message-ui-frame]") === null);
    unmount();
  }
  assert.equal(chunk.requests, 0);
});

// The chart a generated view may use (<Chart>). Its props are an agent's, and
// what a reader gets is marks drawn by Raft, a legend, a name and a table for
// a screen reader, or one line saying why there is no chart. Kept in this
// file: one DOM test file for the surface (docs/development/README.md#dom-test-file-ceiling).
const DATA = [
  { day: "Mon", web: 3, app: 1 },
  { day: "Tue", web: 5, app: 2 },
  { day: "Wed", web: 4, app: 6 },
];


function marks(container: HTMLElement, kind: string): number {
  return container.querySelectorAll(`[data-chart-mark="${kind}"]`).length;
}

test("a bar chart draws one bar per value, axis ticks, a legend for two series, and names itself", () => {
  const { container } = renderWithIntl(<MessageUiChart type="bar" data={DATA} x="day" y={["web", "app"]} title="Signups" yLabel="People" />);
  assert.equal(marks(container, "bar"), 6);
  assert.deepEqual(Array.from(container.querySelectorAll('[data-chart-tick="x"]'), (tick) => tick.textContent), ["Mon", "Tue", "Wed"]);
  assert.deepEqual(Array.from(container.querySelectorAll('[data-chart-tick="y"] text'), (tick) => tick.textContent), ["0", "2", "4", "6"]);
  assert.deepEqual(Array.from(container.querySelectorAll("[data-chart-legend] > span"), (item) => item.textContent), ["web", "app"]);
  assert.equal(container.querySelector("[data-chart-y-label]")?.textContent, "People");
  const image = container.querySelector('svg[role="img"]');
  assert.equal(image?.getAttribute("aria-label"), "Signups. Bar chart of web and app, 3 rows");
  assert.equal(container.querySelector('[data-chart-mark="bar"] title')?.textContent, "web, Mon: 3");
  // The same numbers as a table, outside the image.
  const table = container.querySelector("table");
  assert.ok(table && image && table.classList.contains("sr-only") && !image.contains(table));
  assert.deepEqual(Array.from(table.querySelectorAll("tbody tr"), (row) => row.textContent), ["Mon31", "Tue52", "Wed46"]);
});

test("a line chart draws one line per series with a point per value, and no legend for one series", () => {
  const two = renderWithIntl(<MessageUiChart type="line" data={DATA} x="day" y={["web", "app"]} />);
  assert.equal(marks(two.container, "line"), 2);
  assert.equal(marks(two.container, "point"), 6);
  assert.ok(two.container.querySelector("[data-chart-legend]"));
  two.unmount();

  const one = renderWithIntl(<MessageUiChart type="line" data={[...DATA, { day: "Thu" }]} x="day" y="web" format="percent" />);
  assert.equal(marks(one.container, "line"), 1);
  assert.equal(marks(one.container, "point"), 3, "a row with no value has no point");
  assert.ok(one.container.querySelector("[data-chart-legend]") === null);
  assert.equal(one.container.querySelector('svg[role="img"]')?.getAttribute("aria-label"), "Line chart of web, 4 rows");
  assert.equal(one.container.querySelector('[data-chart-mark="point"] title')?.textContent, "web, Mon: 3%");
});

test("an area chart fills under each line; stacked, the series sit on each other", () => {
  const { container } = renderWithIntl(<MessageUiChart type="area" data={DATA} x="day" y={["web", "app"]} stacked />);
  assert.equal(marks(container, "area"), 2);
  assert.equal(marks(container, "line"), 2);
  // Stacked: the axis covers the largest total (Wed, 4 + 6), not the largest value.
  const ticks = Array.from(container.querySelectorAll('[data-chart-tick="y"] text'), (tick) => Number(tick.textContent));
  assert.ok(Math.max(...ticks) >= 10);
});

test("props a chart can't be drawn from are one line saying why, never a throw", () => {
  for (const props of [{}, { type: "pie", data: DATA, x: "day", y: "web" }, { type: "bar", data: DATA, x: "day", y: "nothing" }, { type: "bar", data: null, x: 1, y: {} }]) {
    const { container, unmount } = renderWithIntl(<MessageUiChart {...props} />);
    const line = container.querySelector('[data-message-ui-chart="invalid"]');
    assert.ok(line?.textContent?.startsWith("Chart can’t be drawn: "), JSON.stringify(props));
    assert.ok(container.querySelector("svg") === null);
    unmount();
  }
});

test("a chart draws the first 500 rows and says the rest were left out; the height is clamped", () => {
  const rows = Array.from({ length: 520 }, (_, index) => ({ n: index, v: index % 7 }));
  const { container } = renderWithIntl(<MessageUiChart type="bar" data={rows} x="n" y="v" height={5000} />);
  assert.equal(container.querySelectorAll("tbody tr").length, 500);
  assert.equal(container.querySelector("[data-chart-truncated]")?.textContent, "Showing the first 500 of 520 rows.");
  assert.equal(container.querySelector('svg[role="img"]')?.getAttribute("height"), "360");
  // Not a label per row: they would run into each other.
  assert.ok(container.querySelectorAll('[data-chart-tick="x"]').length <= 10);
});
