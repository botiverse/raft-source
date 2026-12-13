import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isTestPath } from "../scripts/testLocations";

// An action card's buttons come from its spec (action-card.v1): the server's
// builder puts them in `presentation.card`, and every client draws them the
// same way. A button the web's card frame draws by itself, keyed on the card's
// type, has to be rebuilt by every client and drifts from the spec
// (#proj-apps:#144). Rule: CLAUDE.md, Global constraints.
//
// Every frame button carries `data-action-card-frame-button="<name>"`. The
// ones that still exist are listed below with why; a new one fails here. Put
// the button in the spec builder instead, extending the contract first if it
// has no button kind or intent for it. When a listed one is removed, drop it.

const SRC = path.resolve(__dirname, "../src");
const FRAME_BUTTON = /data-action-card-frame-button=(?:"([^"]+)"|\{)/g;

const FRAME_BUTTONS = new Map<string, string>([
  // Card states the client frame owns (no spec button can say them).
  ["reconfirm", "the card must be confirmed again before any of its buttons run: the frame's state, not a card action"],
  ["frozen", "a move of the card's conversation holds it: the frame's state, disabled"],
  // Being moved into the spec (#proj-apps:#144 steps b and c).
  ["invite-external", "invite card's Invite people until the builder puts `open invite_external` in the spec (#144 step b)"],
  ["decline", "invite card's Decline until the builder puts a `close` in the spec (#144 step b)"],
  ["view-progress", "running batch card's View progress until the result has `open migrate_agent_batch_progress` (#144 step b)"],
  // Replaced by the account model's request card, built with its buttons in the spec.
  ["mcp-request-not-now", "old MCP account request card; replaced by the account model's request card (#144 D1)"],
  ["mcp-request-use", "old MCP account request card; replaced by the account model's request card (#144 D1)"],
  // Under a done card's result.
  ["continue-setup", "installed App's setup link under a done install card, from the result (installedAppSetupUrl)"],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith(".tsx") && !isTestPath(`src/${path.relative(SRC, full).split(path.sep).join("/")}`)) out.push(full);
  }
  return out;
}

test("an action card's frame draws no button of its own outside the listed few", () => {
  const offenders: string[] = [];
  const seen = new Set<string>();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(FRAME_BUTTON)) {
      const line = source.slice(0, match.index).split("\n").length;
      const name = match[1];
      // A computed name can't be checked against the list.
      if (name === undefined) {
        offenders.push(`${rel}:${line} (computed name)`);
        continue;
      }
      seen.add(name);
      if (!FRAME_BUTTONS.has(name)) offenders.push(`${rel}:${line} "${name}"`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "put the card's buttons in its spec builder (actionCardSpecBuilder.ts), extending the action-card contract first if it lacks the kind or intent; see CLAUDE.md, Global constraints",
  );
  for (const name of FRAME_BUTTONS.keys()) {
    assert.ok(seen.has(name), `no frame button "${name}" any more: drop it from FRAME_BUTTONS`);
  }
});
