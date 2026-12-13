// Focus (`agent_focus_v0`) in entry 3 ("Your channel/thread attention"), plus
// the ungated CLI subcommands added alongside it (`raft integration exec`,
// `raft action view`, `raft action withdraw`) and the unified `raft task assign`
// `--reason` guidance across both audiences.
import { buildRaftCliGuideMarkdown, buildRaftCliGuideSections } from "./raftCliGuide";

const identity = { handle: "alice", displayName: "Alice" };

test("agentFocus on: entry 3 lists raft focus and raft unfocus for both audiences", () => {
  const managed = buildRaftCliGuideSections({ audience: "managed-runner", identity, agentFocus: true }).communication;
  expect(managed).toContain("`raft thread follow`, `raft thread unfollow`, `raft focus`, `raft unfocus`.");

  const selfHosted = buildRaftCliGuideMarkdown(identity, { agentFocus: true });
  expect(selfHosted).toContain("`raft thread follow`, `raft thread unfollow`, `raft focus`, `raft unfocus`.");
});

test("agentFocus off or absent: entry 3 omits raft focus and raft unfocus", () => {
  const absent = buildRaftCliGuideSections({ audience: "managed-runner", identity }).communication;
  expect(buildRaftCliGuideSections({ audience: "managed-runner", identity, agentFocus: false }).communication).toBe(absent);
  expect(absent).toContain("`raft thread follow`, `raft thread unfollow`.");
  expect(absent).not.toContain("raft focus");
  expect(absent).not.toContain("raft unfocus");
});

test("entries 8 and 10 list raft integration exec/app and raft action prepare/list/view/withdraw", () => {
  const text = buildRaftCliGuideSections({ audience: "managed-runner", identity }).communication;
  expect(text).toContain("8. **Integrations** — `raft integration list`, `raft integration marketplace`, `raft integration login`, `raft integration env`, `raft integration invoke`, `raft integration exec`, `raft integration app`.");
  expect(text).toContain("10. **Action cards** — `raft action prepare`, `raft action list`, `raft action view`, `raft action withdraw`.");
});

test("Tasks section uses --reason for task assignment without asking for a duplicate conversation message", () => {
  for (const audience of ["managed-runner", "self-hosted-runner"] as const) {
    const tasks = buildRaftCliGuideSections({ audience, identity }).tasks;
    expect(tasks).toContain("send no separate message about it");
    expect(tasks).not.toContain("say in its conversation exactly what you need");
    expect(tasks).toContain("--reason \"what you need from them\"");
  }
});
