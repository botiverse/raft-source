import assert from "node:assert/strict";
import type { AgentAccessList, AgentAccessRow } from "../src/features/apps/agentAccessRows";
import { buildAgentAccessSummary, inlinePendingRows, summaryNames } from "../src/features/apps/agentAccessSummaryModel";

// What the installed App's detail keeps of "Who can use it" in place of its agent list
// (#wg-apps-ux:#20): a summary whose length doesn't depend on how many agents there are, and the
// sign-in requests that need the viewer's decision (up to three).

function row(name: string, on: boolean, fields: Partial<AgentAccessRow> = {}): AgentAccessRow {
  return { agentId: name.toLowerCase(), name, avatarUrl: null, creator: null, on, locked: false, ...fields };
}

function listOf(rows: AgentAccessRow[], othersCount = 0): AgentAccessList {
  return { rows, onCount: rows.filter((item) => item.on).length, othersCount };
}

const asked = (name: string, fields: Partial<AgentAccessRow> = {}) =>
  row(name, false, { pending: { id: `req-${name}`, agentId: name.toLowerCase(), clientId: "tracker", createdAt: "2026-11-20T00:00:00.000Z" }, ...fields });

test("names: up to three as they are; more than three, the first two and how many more (never 'and 1 more')", () => {
  assert.equal(summaryNames([]), null);
  assert.deepEqual(summaryNames([row("DD", true), row("Elon", true), row("Rosie", true)]), { names: ["DD", "Elon", "Rosie"], more: 0, count: 3 });
  assert.deepEqual(summaryNames(["DD", "Elon", "Rosie", "Kirby"].map((name) => row(name, true))), { names: ["DD", "Elon"], more: 2, count: 4 });
});

test("an owner or admin on All agents: how many in all, and who is turned off", () => {
  const rows = [row("DD", false), row("Elon", true), row("Rosie", false), row("Kirby", true)];
  assert.deepEqual(buildAgentAccessSummary(listOf(rows), "all", true), { kind: "all", total: 4, off: { names: ["DD", "Rosie"], more: 0, count: 2 } });
  assert.deepEqual(buildAgentAccessSummary(listOf([row("DD", true)]), "all", true), { kind: "all", total: 1, off: null });
});

test("an owner or admin on Selected agents: the faces (three) and names of the agents that are on, in the list's order", () => {
  const rows = ["DD", "Elon", "Rosie", "Kirby", "Wug"].map((name) => row(name, true)).concat(row("Pika", false));
  const summary = buildAgentAccessSummary(listOf(rows), "selected", true);
  assert.equal(summary?.kind, "selected");
  if (summary?.kind !== "selected") return;
  assert.deepEqual(summary.faces.map((face) => face.name), ["DD", "Elon", "Rosie"]);
  assert.deepEqual(summary.on, { names: ["DD", "Elon"], more: 3, count: 5 });
  assert.deepEqual(buildAgentAccessSummary(listOf([row("Pika", false)]), "selected", true), { kind: "selected", faces: [], on: null });
});

test("anyone else: how many of their agents can use it; All agents names theirs turned off, Selected agents theirs on", () => {
  const rows = [row("Atlas", true), row("Mira", false), row("Rook", true)];
  const all = buildAgentAccessSummary(listOf(rows, 3), "all", false);
  assert.deepEqual(all, { kind: "yours", mode: "all", onCount: 2, total: 3, faces: [], names: { names: ["Mira"], more: 0, count: 1 } });
  const selected = buildAgentAccessSummary(listOf(rows, 3), "selected", false);
  assert.equal(selected?.kind, "yours");
  if (selected?.kind !== "yours") return;
  assert.deepEqual(selected.faces.map((face) => face.name), ["Atlas", "Rook"]);
  assert.deepEqual(selected.names, { names: ["Atlas", "Rook"], more: 0, count: 2 });
});

test("no agents listed for the viewer: nothing to sum up", () => {
  assert.equal(buildAgentAccessSummary(listOf([], 4), "all", false), null);
  assert.equal(buildAgentAccessSummary(listOf([]), "selected", true), null);
});

test("the requests kept on the detail: those the viewer can answer, up to three, and how many more", () => {
  const rows = [asked("A"), asked("B"), asked("Locked", { locked: true }), asked("C"), asked("D"), asked("E"), row("F", true)];
  const { rows: inline, more } = inlinePendingRows(rows);
  assert.deepEqual(inline.map((item) => item.name), ["A", "B", "C"]);
  assert.equal(more, 2);
  assert.deepEqual(inlinePendingRows([row("F", true)]), { rows: [], more: 0 });
});
