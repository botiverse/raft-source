// The Inline views entry of the command list (#proj-chat:#74,
// docs/contracts/message-gen-ui.md "Agent guidance"): only where the Server
// takes views and the reader's CLI has `--ui` and `raft ui guide` (the guide
// option `genUi`). Off or absent, no part of the guide names the feature, and
// the Manual's overview page is built without it.
import assert from "node:assert/strict";

import { buildRaftCliGuideMarkdown, buildRaftCliGuideSections, buildRaftCliOverviewMdx, GEN_UI_COMMANDS_ENTRY, PROC_COMMANDS_ENTRY, type BuildRaftCliGuideSectionsOptions } from "./raftCliGuide";

const identity = { handle: "alice", displayName: "Alice" };
const AUDIENCES = ["managed-runner", "self-hosted-runner"] as const;
const NAMES_THE_FEATURE = ["Inline views", "--ui", "raft ui guide", "raft ui source", "raft ui"];

function sections(options: Partial<BuildRaftCliGuideSectionsOptions>): Record<string, string> {
  return buildRaftCliGuideSections({ audience: "managed-runner", identity, ...options }) as unknown as Record<string, string>;
}

/** Every section of the guide, as one text. */
function wholeGuide(options: Partial<BuildRaftCliGuideSectionsOptions>): string {
  return Object.values(sections(options)).filter((value): value is string => typeof value === "string").join("\n\n");
}

/** The command list's numbered entries, in order: `[number, text]`. */
function entries(text: string): Array<[number, string]> {
  return [...text.matchAll(/^(\d+)\. (\*\*.*)$/gmu)].map((match) => [Number(match[1]), match[2]!]);
}

test("genUi off or absent: no part of the guide names the feature, for either audience", () => {
  for (const audience of AUDIENCES) {
    const absent = wholeGuide({ audience });
    assert.equal(wholeGuide({ audience, genUi: false }), absent, audience);
    for (const name of NAMES_THE_FEATURE) assert.ok(!absent.includes(name), `${audience}: ${name}`);
    // Whatever else is on.
    const others = wholeGuide({ audience, agentContextView: true, procJobs: true, enabledApps: ["artifacts"], agentFocus: true, inboxItems: true, messageEditDelete: true });
    for (const name of NAMES_THE_FEATURE) assert.ok(!others.includes(name), `${audience}, everything else on: ${name}`);
  }
  for (const text of [buildRaftCliGuideMarkdown(), buildRaftCliGuideMarkdown(identity, {}), buildRaftCliGuideMarkdown(identity, { genUi: false }), buildRaftCliOverviewMdx()]) {
    for (const name of NAMES_THE_FEATURE) assert.ok(!text.includes(name), name);
  }
});

test("genUi on: exactly one numbered entry, the controlled text verbatim, for either audience", () => {
  assert.match(GEN_UI_COMMANDS_ENTRY, /^\*\*Inline views\*\* — `raft message send --ui <file\.tsx>` /u);
  assert.ok(GEN_UI_COMMANDS_ENTRY.includes("most messages stay plain text"));
  assert.ok(GEN_UI_COMMANDS_ENTRY.endsWith("Run `raft ui guide` before your first one."));
  assert.ok(!/[\r\n]/u.test(GEN_UI_COMMANDS_ENTRY), "one line");
  for (const audience of AUDIENCES) {
    const text = sections({ audience, genUi: true }).communication!;
    const found = entries(text).filter(([, entry]) => entry === GEN_UI_COMMANDS_ENTRY);
    assert.equal(found.length, 1, audience);
    assert.equal(text.split("Inline views").length - 1, 1, `${audience}: named once`);
    // Only the entry is added.
    assert.equal(text.replace(`\n${found[0]![0]}. ${GEN_UI_COMMANDS_ENTRY}`, ""), sections({ audience }).communication, audience);
  }
  const markdown = buildRaftCliGuideMarkdown(identity, { genUi: true });
  assert.equal(markdown.split(GEN_UI_COMMANDS_ENTRY).length - 1, 1, "the external agent's guide");
});

test("genUi on: numbered after the apps' and the context entries, before the proc entry; numbers stay consecutive", () => {
  for (const audience of AUDIENCES)
  for (const genUi of [false, true])
  for (const agentContextView of [false, true])
  for (const procJobs of [false, true])
  for (const enabledApps of [[], ["artifacts"]]) {
    const where = JSON.stringify({ audience, genUi, agentContextView, procJobs, enabledApps });
    const list = entries(sections({ audience, genUi, agentContextView, procJobs, enabledApps }).communication!);
    const numbers = list.map(([number]) => number);
    assert.deepEqual(numbers, numbers.map((_, index) => index + 1), where);
    const genUiAt = list.findIndex(([, entry]) => entry === GEN_UI_COMMANDS_ENTRY);
    const procAt = list.findIndex(([, entry]) => entry === PROC_COMMANDS_ENTRY);
    assert.equal(genUiAt !== -1, genUi, where);
    if (!genUi) continue;
    // The proc entry is a managed runner's; where it is, it stays last, right after this one.
    if (procAt !== -1) {
      assert.equal(genUiAt, procAt - 1, where);
      assert.equal(procAt, list.length - 1, where);
    } else {
      assert.equal(genUiAt, list.length - 1, where);
    }
    // Everything before it is what the list has without it: the fixed entries, the apps', the context entry.
    const without = entries(sections({ audience, genUi: false, agentContextView, procJobs: false, enabledApps }).communication!);
    assert.deepEqual(list.slice(0, genUiAt), without, where);
  }
});
