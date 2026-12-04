// The hover reaction bar is one row. raft-ui 0.106.0 made every PopoverContent a flex column, and the bar's buttons
// sit directly in the popup, so its own class must set the row direction or the eight reactions stack.
import "./helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";
import { Popover, PopoverContent } from "@botiverse/raft-ui";
import { QUICK_REACTION_BAR_POPUP_CLASS } from "../src/components/message/reactionConstants";

afterEach(() => {
  cleanup();
});

test("the reaction bar's popup lays its buttons out in a row, not raft-ui's popover column", () => {
  render(
    <Popover open>
      <PopoverContent className={QUICK_REACTION_BAR_POPUP_CLASS} data-testid="bar">
        <button type="button">👍</button>
      </PopoverContent>
    </Popover>,
  );
  const bar = screen.getByTestId("bar");
  assert.ok(bar.classList.contains("flex-row"), "the bar is a row");
  assert.ok(!bar.classList.contains("flex-col"), "raft-ui's column is overridden");
});
