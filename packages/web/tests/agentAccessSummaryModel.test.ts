import assert from "node:assert/strict";
import type { AgentAccessRow } from "../src/features/apps/agentAccessRows";
import { inlinePendingRows, summaryNames, turnedOffNames } from "../src/features/apps/agentAccessSummaryModel";

// What the installed App's detail keeps of "Who can use it" in place of its agent list
// (#wg-apps-ux:#20, App detail v6): the card's names of who is turned off, and the sign-in requests
// that need the viewer's decision (up to three where a dialog holds the rest).

function row(name: string, on: boolean, fields: Partial<AgentAccessRow> = {}): AgentAccessRow {
  return { agentId: name.toLowerCase(), name, avatarUrl: null, creator: null, on, locked: false, ...fields };
}

const asked = (name: string, fields: Partial<AgentAccessRow> = {}) =>
  row(name, false, { pending: { id: `req-${name}`, agentId: name.toLowerCase(), clientId: "tracker", createdAt: "2026-11-20T00:00:00.000Z" }, ...fields });

test("names: up to three as they are; more than three, the first two and how many more (never 'and 1 more')", () => {
  assert.equal(summaryNames([]), null);
  assert.deepEqual(summaryNames([row("DD", true), row("Elon", true), row("Rosie", true)]), { names: ["DD", "Elon", "Rosie"], more: 0, count: 3 });
  assert.deepEqual(summaryNames(["DD", "Elon", "Rosie", "Kirby"].map((name) => row(name, true))), { names: ["DD", "Elon"], more: 2, count: 4 });
});

test("the card's turned off line: who of the list is off, by name", () => {
  const rows = [row("DD", false), row("Elon", true), row("Rosie", false), row("Kirby", true)];
  assert.deepEqual(turnedOffNames(rows), { names: ["DD", "Rosie"], more: 0, count: 2 });
  assert.equal(turnedOffNames([row("DD", true)]), null);
});

test("the requests kept on the detail: those the viewer can answer, up to three, and how many more", () => {
  const rows = [asked("A"), asked("B"), asked("Locked", { locked: true }), asked("C"), asked("D"), asked("E"), row("F", true)];
  const { rows: inline, more } = inlinePendingRows(rows);
  assert.deepEqual(inline.map((item) => item.name), ["A", "B", "C"]);
  assert.equal(more, 2);
  assert.deepEqual(inlinePendingRows([row("F", true)]), { rows: [], more: 0 });
  // No dialog to hold the rest (anyone but an owner or admin): all of them on the detail.
  assert.deepEqual(inlinePendingRows(rows, Infinity).rows.map((item) => item.name), ["A", "B", "C", "D", "E"]);
});
