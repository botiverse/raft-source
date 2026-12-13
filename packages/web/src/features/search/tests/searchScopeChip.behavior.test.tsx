// A conversation's own search shows its scope in the filter row as the
// selected channel filter: a control at the row's height whose press leaves
// the scope for search everywhere (Raft DS › Search › Behavior; Jasper,
// #proj-mobile:38e3d243). Not a smaller badge that does nothing.
import assert from "node:assert/strict";
import { cleanup, fireEvent } from "@testing-library/react";
import { renderWithIntl } from "../../../../tests/helpers/intl";
import { SearchFilterBar } from "../SearchFilterBar";
import type { SearchFilterControls } from "../useSearchFilters";
import { useChannelStore } from "../../../store/channelStore";

const noop = () => {};
const filters = {
  openFilterMenu: null,
  channelFilterQuery: "",
  senderFilterQuery: "",
  clearAllFilters: noop,
  filteredChannels: [],
  filteredSenderOptions: [],
  selectedSender: null,
  setScopeFilters: noop,
  handleFromMenuOpenChange: noop,
  handleScopeMenuOpenChange: noop,
  handleChannelMenuOpenChange: noop,
  handleTimeMenuOpenChange: noop,
  handleSortMenuOpenChange: noop,
  senderItemIds: [],
  senderItemLabel: () => "",
  handleSenderInputChange: noop,
  handleSenderChange: noop,
  clearSenderFilter: noop,
  clearChannelFilter: noop,
  channelItemIds: [],
  channelItemLabel: () => "",
  handleChannelInputChange: noop,
  handleChannelChange: noop,
  timeRangeItems: [],
  handleTimeRangeChange: noop,
  sortItems: [],
  handleSortChange: noop,
  sortByRecent: noop,
} as unknown as SearchFilterControls;

type ScopePlace = { id: string; kind: "channel" | "dm" | "lounge"; text: string; label: string };

function renderBar(scopePlace: ScopePlace, onLeaveScope: () => void) {
  return renderWithIntl(
    <SearchFilterBar
      overlayChrome={false}
      filters={filters}
      senderIdParam=""
      scopes={[]}
      scopePlace={scopePlace}
      onLeaveScope={onLeaveScope}
      channelIdParam="ch-design"
      channels={[]}
      dmChannels={[]}
      serverPublicPageLive={false}
      timeRange="any"
      sort="relevance"
      query=""
      hasActiveFilters={false}
    />,
  );
}

afterEach(() => {
  cleanup();
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
});

const design: ScopePlace = { id: "ch-design", kind: "channel", text: "design", label: "#design" };
const iconClass = (chip: HTMLElement) => chip.querySelector("svg")?.getAttribute("class") ?? "";

it("draws the scope as the selected channel filter, and pressing it leaves the scope", () => {
  let left = 0;
  const view = renderBar(design, () => { left += 1; });
  const chip = view.getByTestId("search-scope-chip");
  assert.equal(chip.tagName, "BUTTON");
  assert.equal(chip.getAttribute("data-active"), "");
  assert.equal(chip.textContent, "design");
  assert.equal(chip.getAttribute("aria-label"), "In #design. Search everywhere");
  assert.ok(view.queryByTestId("search-channel-chip") === null, "the scope is not also a channel filter");
  fireEvent.click(chip);
  assert.equal(left, 1);
});

it("names a person's scope without its @ (the icon says it)", () => {
  const view = renderBar({ id: "dm-kirby", kind: "dm", text: "kirby", label: "@kirby" }, noop);
  const chip = view.getByTestId("search-scope-chip");
  assert.equal(chip.textContent, "kirby");
  assert.match(iconClass(chip), /lucide-at-sign/);
});

it("draws the place's own icon, as the channel filter does: a private channel's lock, a Lounge's sofa", () => {
  useChannelStore.setState({ channels: [{ id: "ch-design", name: "design", type: "private", joined: true }], dmChannels: [] } as never);
  const priv = renderBar(design, noop);
  assert.match(iconClass(priv.getByTestId("search-scope-chip")), /lucide-lock/);
  cleanup();
  const lounge = renderBar({ id: "lg-atlas", kind: "lounge", text: "Atlas's Lounge", label: "Atlas's Lounge" }, noop);
  const chip = lounge.getByTestId("search-scope-chip");
  assert.match(iconClass(chip), /lucide-sofa/);
  assert.equal(chip.textContent, "Atlas's Lounge");
  assert.equal(chip.getAttribute("aria-label"), "In Atlas's Lounge. Search everywhere");
});
