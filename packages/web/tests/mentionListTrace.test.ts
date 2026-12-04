import assert from "node:assert/strict";

import {
  __setMentionListEmitterForTest,
  MENTION_LIST_CANDIDATE_CAP,
  mentionListAttrs,
  reportMentionList,
} from "../src/utils/mentionListTrace";

type Emitted = Readonly<{ name: string; attrs: Record<string, unknown> }>;

function capture(): Emitted[] {
  const emitted: Emitted[] = [];
  __setMentionListEmitterForTest((name, attrs) => { emitted.push({ name, attrs }); });
  return emitted;
}

afterEach(() => {
  __setMentionListEmitterForTest(null);
});

test("a shown @ list reports whole-ms wait, scope and whether the roster had arrived", () => {
  const { client_scheme: clientScheme, ...attrs } = mentionListAttrs({
    outcome: "shown",
    waitMs: 1234.6,
    candidateCount: 8,
    memberScoped: true,
    membersLoaded: false,
  });
  assert.deepEqual(attrs, {
    outcome: "shown",
    wait_ms: 1235,
    candidate_count: 8,
    scope: "member_scoped",
    members_loaded: false,
  });
  assert.ok(["app", "https", "http", "other"].includes(clientScheme as string));
});

test("an empty close reports server_wide scope and clamps counts", () => {
  const attrs = mentionListAttrs({
    outcome: "closed_empty",
    waitMs: -3,
    candidateCount: 50_000,
    memberScoped: false,
    membersLoaded: true,
  });
  assert.equal(attrs.outcome, "closed_empty");
  assert.equal(attrs.wait_ms, 0);
  assert.equal(attrs.candidate_count, MENTION_LIST_CANDIDATE_CAP);
  assert.equal(attrs.scope, "server_wide");
  assert.equal(attrs.members_loaded, true);
});

test("reportMentionList emits one slock.composer.mention_list event", () => {
  const emitted = capture();
  reportMentionList({ outcome: "shown", waitMs: 5, candidateCount: 2, memberScoped: false, membersLoaded: true });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.name, "slock.composer.mention_list");
  assert.equal(emitted[0]!.attrs.wait_ms, 5);
});

test("a throwing emitter never reaches the composer", () => {
  __setMentionListEmitterForTest(() => { throw new Error("pipeline down"); });
  assert.doesNotThrow(() => reportMentionList({
    outcome: "closed_empty", waitMs: 1, candidateCount: 0, memberScoped: true, membersLoaded: false,
  }));
});
