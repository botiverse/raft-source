// #proj-apps:#101 (RFC 081 §15.5, D24-D26): the a-f wake table, every row and
// every exception, decided per event, first match wins; the cap on wakes past
// the agent's choices or the App's declaration; who follows a Topic again.
import assert from "node:assert/strict";
import { test } from "vitest";

import { APP_AGENT_EVENT_RELATIONS, type AppNotificationCategory } from "@botiverse/raft-shared";
import { APP_WAKE_PIERCE_CAP_PER_HOUR, decideAppEventWake, type AppWakeDecision, type AppWakeDecisionInput } from "./appNotificationWakeRules";

const CATEGORIES: AppNotificationCategory[] = [
  { id: "checks", name: "Checks", description: "d", inboxOnly: false, deprecated: false },
  { id: "merged", name: "Merged", description: "d", inboxOnly: true, deprecated: false },
  { id: "old", name: "Old", description: "d", inboxOnly: true, deprecated: true },
];

type Case = {
  name: string;
  event?: Partial<AppWakeDecisionInput["event"]>;
  topic?: AppWakeDecisionInput["topic"];
  appMuted?: boolean;
  mutedCategories?: string[];
  pierced?: number;
  step?: AppWakeDecisionInput["step"];
  expect: Partial<AppWakeDecision> & Pick<AppWakeDecision, "outcome" | "rule">;
};

function decide(c: Omit<Case, "name" | "expect">): AppWakeDecision {
  return decideAppEventWake({
    event: { relation: null, category: null, objectState: null, delivery: "wake", hasObjectRef: true, ...c.event },
    topic: c.topic ?? null,
    mutes: { app: c.appMuted ?? false, categories: new Set(c.mutedCategories ?? []) },
    categories: CATEGORIES,
    piercedWakesLastHour: c.pierced ?? 0,
    step: c.step ?? "rollout",
  });
}

const CASES: Case[] = [
  // a
  { name: "a: an unfollowed Topic is not listed", topic: "unfollowed", expect: { outcome: "hidden", rule: "a", refollowed: false } },
  { name: "a: author never follows an unfollowed Topic again", topic: "unfollowed", event: { relation: "author" }, expect: { outcome: "hidden", rule: "a", refollowed: false } },
  { name: "a: delivery wake does not get past an unfollow", topic: "unfollowed", event: { delivery: "wake" }, expect: { outcome: "hidden", rule: "a" } },
  { name: "a: mentioned follows again, then b wakes (pierced)", topic: "unfollowed", event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", refollowed: true, pierced: true } },
  { name: "a: assignee follows again, then e wakes (pierced by the re-follow)", topic: "unfollowed", event: { relation: "assignee" }, expect: { outcome: "wake", rule: "e", refollowed: true, pierced: true, autoFollowed: false } },
  { name: "a: review_requested follows again, then e wakes", topic: "unfollowed", event: { relation: "review_requested" }, expect: { outcome: "wake", rule: "e", refollowed: true, pierced: true } },
  // Tenny: following again never wakes by itself.
  { name: "a+c: App muted and Topic unfollowed, assignee: listed again, followed again, inbox only", topic: "unfollowed", appMuted: true, event: { relation: "assignee" }, expect: { outcome: "inbox", rule: "c", refollowed: true, pierced: false } },
  { name: "a+c: category muted and Topic unfollowed, review_requested: inbox only, followed again", topic: "unfollowed", mutedCategories: ["checks"], event: { relation: "review_requested", category: "checks" }, expect: { outcome: "inbox", rule: "c", refollowed: true } },
  { name: "a+b: App muted and Topic unfollowed, mentioned: wakes (b), followed again", topic: "unfollowed", appMuted: true, event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", refollowed: true, pierced: true } },
  { name: "a+d: Topic unfollowed, assignee on an inbox-only category: d does not apply, e wakes", topic: "unfollowed", event: { relation: "assignee", category: "merged" }, expect: { outcome: "wake", rule: "e", refollowed: true, pierced: true } },
  // b
  { name: "b: mentioned wakes and follows a Topic it has no choice for (as a mention follows a Raft thread)", event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", pierced: true, refollowed: false, autoFollowed: true } },
  { name: "b: mentioned on a followed Topic does not follow again", topic: "followed", event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", autoFollowed: false } },
  { name: "b: mentioned without object.ref follows nothing", event: { relation: "mentioned", hasObjectRef: false }, expect: { outcome: "wake", rule: "b", autoFollowed: false } },
  { name: "b: mentioned through an App mute still follows the Topic", appMuted: true, event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", autoFollowed: true } },
  { name: "b: mentioned gets through an App mute", appMuted: true, event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b" } },
  { name: "b: mentioned gets through a category mute", mutedCategories: ["checks"], event: { relation: "mentioned", category: "checks" }, expect: { outcome: "wake", rule: "b" } },
  { name: "b: mentioned gets through closed", event: { relation: "mentioned", objectState: "closed" }, expect: { outcome: "wake", rule: "b" } },
  { name: "b: mentioned gets through delivery inbox", event: { relation: "mentioned", delivery: "inbox" }, expect: { outcome: "wake", rule: "b" } },
  { name: "b: mentioned gets through an inbox-only category", event: { relation: "mentioned", category: "merged" }, expect: { outcome: "wake", rule: "b" } },
  // c
  { name: "c: App muted, no relation", appMuted: true, expect: { outcome: "inbox", rule: "c" } },
  { name: "c: App muted holds in a followed Topic", appMuted: true, topic: "followed", expect: { outcome: "inbox", rule: "c" } },
  { name: "c: App muted holds back assignee", appMuted: true, event: { relation: "assignee" }, expect: { outcome: "inbox", rule: "c", autoFollowed: false } },
  { name: "c: App muted holds back review_requested", appMuted: true, event: { relation: "review_requested" }, expect: { outcome: "inbox", rule: "c" } },
  { name: "c: the muted category", mutedCategories: ["checks"], event: { category: "checks", relation: "author" }, expect: { outcome: "inbox", rule: "c" } },
  { name: "c: a deprecated category's mute still matches", mutedCategories: ["old"], event: { category: "old", relation: "assignee" }, expect: { outcome: "inbox", rule: "c" } },
  { name: "c: another category's mute does not", mutedCategories: ["merged"], event: { category: "checks", relation: "author" }, expect: { outcome: "wake", rule: "e" } },
  { name: "c: a category mute does not hold the default category", mutedCategories: ["checks"], event: { category: null, relation: "author" }, expect: { outcome: "wake", rule: "e" } },
  // d
  { name: "d: inbox-only category", event: { category: "merged" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d: inbox-only category holds back author", event: { category: "merged", relation: "author" }, expect: { outcome: "inbox", rule: "d", autoFollowed: false } },
  { name: "d: inbox-only category in a followed Topic", topic: "followed", event: { category: "merged" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d: closed", event: { objectState: "closed" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d: closed with no relation in a followed Topic", topic: "followed", event: { objectState: "closed" }, expect: { outcome: "inbox", rule: "d" } },
  // A closed object doesn't hold back its author (#proj-apps:#101): e decides, no pierce.
  { name: "d: closed does not hold back author in a followed Topic: e wakes", topic: "followed", event: { objectState: "closed", relation: "author" }, expect: { outcome: "wake", rule: "e", autoFollowed: false, pierced: false } },
  { name: "d: closed author, Topic not followed yet: e wakes and follows (first relation)", event: { objectState: "closed", relation: "author" }, expect: { outcome: "wake", rule: "e", autoFollowed: true, pierced: false } },
  { name: "d: closed author at step 3: e wakes", step: "step3", event: { objectState: "closed", relation: "author" }, expect: { outcome: "wake", rule: "e", pierced: false } },
  { name: "d: closed author with delivery inbox: the App's choice holds", event: { objectState: "closed", relation: "author", delivery: "inbox" }, expect: { outcome: "inbox", rule: "d", autoFollowed: false } },
  { name: "d: closed author on an inbox-only category: the App's declaration holds", event: { objectState: "closed", relation: "author", category: "merged" }, expect: { outcome: "inbox", rule: "d", autoFollowed: false } },
  { name: "c: closed author, the agent muted the App: c first", appMuted: true, event: { objectState: "closed", relation: "author" }, expect: { outcome: "inbox", rule: "c" } },
  { name: "c: closed author, the agent muted the category: c first", mutedCategories: ["checks"], event: { objectState: "closed", relation: "author", category: "checks" }, expect: { outcome: "inbox", rule: "c" } },
  { name: "a: closed author on an unfollowed Topic: not listed", topic: "unfollowed", event: { objectState: "closed", relation: "author" }, expect: { outcome: "hidden", rule: "a", refollowed: false } },
  { name: "d: delivery inbox stays valid for good", event: { delivery: "inbox" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d: delivery inbox with author", event: { delivery: "inbox", relation: "author" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d: delivery inbox at step 3 too", step: "step3", event: { delivery: "inbox" }, expect: { outcome: "inbox", rule: "d" } },
  { name: "d exception: review_requested on an inbox-only category wakes (e), pierced", event: { category: "merged", relation: "review_requested" }, expect: { outcome: "wake", rule: "e", pierced: true, autoFollowed: true } },
  { name: "d exception: assignee on closed wakes (e), pierced", event: { objectState: "closed", relation: "assignee" }, expect: { outcome: "wake", rule: "e", pierced: true } },
  { name: "d exception: assignee with delivery inbox wakes (e), pierced", event: { delivery: "inbox", relation: "assignee" }, expect: { outcome: "wake", rule: "e", pierced: true } },
  { name: "d exception does not apply without a declaration: assignee is a plain e wake", event: { relation: "assignee" }, expect: { outcome: "wake", rule: "e", pierced: false, autoFollowed: true } },
  // e
  { name: "e: author wakes and follows the Topic", event: { relation: "author" }, expect: { outcome: "wake", rule: "e", autoFollowed: true, pierced: false } },
  { name: "e: review_requested wakes and follows the Topic", event: { relation: "review_requested" }, expect: { outcome: "wake", rule: "e", autoFollowed: true } },
  { name: "e: a followed Topic wakes without a relation", topic: "followed", expect: { outcome: "wake", rule: "e", autoFollowed: false } },
  { name: "e: a followed Topic with a relation does not follow again", topic: "followed", event: { relation: "author" }, expect: { outcome: "wake", rule: "e", autoFollowed: false } },
  { name: "e: a relation without object.ref wakes but follows nothing (the catch-all item is no Topic)", event: { relation: "author", hasObjectRef: false }, expect: { outcome: "wake", rule: "e", autoFollowed: false } },
  { name: "e at step 3 too", step: "step3", event: { relation: "author" }, expect: { outcome: "wake", rule: "e" } },
  // f
  { name: "f: no relation, not followed: as delivery wake until step 3", expect: { outcome: "wake", rule: "f", pierced: false } },
  { name: "f: at step 3, inbox only", step: "step3", expect: { outcome: "inbox", rule: "f" } },
  { name: "f: an uncategorised event in a declared App is f too", event: { category: "checks" }, step: "step3", expect: { outcome: "inbox", rule: "f" } },
  // the cap
  { name: "cap: the 20th b wake in an hour is held to the inbox, and still follows the Topic", pierced: APP_WAKE_PIERCE_CAP_PER_HOUR, event: { relation: "mentioned" }, expect: { outcome: "inbox", rule: "b", capped: true, pierced: false, autoFollowed: true } },
  { name: "cap: under it, b wakes", pierced: APP_WAKE_PIERCE_CAP_PER_HOUR - 1, event: { relation: "mentioned" }, expect: { outcome: "wake", rule: "b", capped: false, pierced: true } },
  { name: "cap: a re-follow wake past the cap is held to the inbox, the Topic still followed again", pierced: APP_WAKE_PIERCE_CAP_PER_HOUR, topic: "unfollowed", event: { relation: "assignee" }, expect: { outcome: "inbox", rule: "e", capped: true, refollowed: true } },
  { name: "cap: a d-exception wake past the cap is held to the inbox, the Topic still followed", pierced: APP_WAKE_PIERCE_CAP_PER_HOUR, event: { relation: "review_requested", objectState: "closed" }, expect: { outcome: "inbox", rule: "e", capped: true, autoFollowed: true } },
  { name: "cap: a closed author's e wake neither counts against it nor is held by it", pierced: 1000, event: { objectState: "closed", relation: "author" }, expect: { outcome: "wake", rule: "e", capped: false, pierced: false } },
  { name: "cap: a plain e wake does not count against it", pierced: 1000, event: { relation: "assignee" }, expect: { outcome: "wake", rule: "e", capped: false, pierced: false } },
  { name: "cap: a followed Topic's wake does not count against it", pierced: 1000, topic: "followed", expect: { outcome: "wake", rule: "e", capped: false } },
];

for (const c of CASES) {
  test(`wake rules: ${c.name}`, () => {
    const decision = decide(c);
    const wanted: AppWakeDecision = { refollowed: false, autoFollowed: false, pierced: false, capped: false, ...c.expect } as AppWakeDecision;
    for (const key of Object.keys(c.expect) as (keyof AppWakeDecision)[]) {
      assert.equal(decision[key], wanted[key], `${key} for ${c.name}: ${JSON.stringify(decision)}`);
    }
    // Invariants of every decision.
    if (decision.pierced) assert.equal(decision.outcome, "wake", "only an actual wake counts against the cap");
    if (decision.capped) assert.equal(decision.outcome, "inbox");
    if (decision.outcome === "hidden") assert.equal(decision.rule, "a");
  });
}

test("wake rules: Topic unfollowed, 21 assignee events in an hour, the agent unfollowing again after each: 20 wake, the 21st goes to the inbox (capped)", () => {
  let pierced = 0;
  const outcomes: string[] = [];
  for (let index = 0; index < 21; index += 1) {
    const decision = decide({ topic: "unfollowed", event: { relation: "assignee", category: "checks" }, pierced });
    assert.equal(decision.refollowed, true);
    outcomes.push(decision.outcome);
    if (decision.pierced) pierced += 1;
  }
  assert.deepEqual(outcomes, [...Array(20).fill("wake"), "inbox"]);
  assert.equal(decide({ topic: "unfollowed", event: { relation: "assignee" }, pierced }).capped, true);
});

test("wake rules: author on the first event follows; after an unfollow author never brings it back, review_requested does", () => {
  const first = decide({ topic: null, event: { relation: "author" } });
  assert.equal(first.autoFollowed, true);
  assert.equal(decide({ topic: "unfollowed", event: { relation: "author" } }).outcome, "hidden");
  const back = decide({ topic: "unfollowed", event: { relation: "review_requested" } });
  assert.equal(back.refollowed, true);
  assert.equal(back.autoFollowed, false, "a re-follow is not an automatic first follow");
});

test("wake rules: mentioned first on a Topic follows it, so its later updates without a relation wake by e at step 3, not f", () => {
  const first = decide({ topic: null, event: { relation: "mentioned" } });
  assert.equal(first.rule, "b");
  assert.equal(first.autoFollowed, true);
  const later = decide({ topic: first.autoFollowed ? "followed" : null, step: "step3" });
  assert.deepEqual([later.outcome, later.rule], ["wake", "e"]);
});

test("wake rules: closed holds back no relation, and every relation but author goes by its own rule (mentioned b, review_requested / assignee the d exception)", () => {
  assert.deepEqual(pick(decide({ event: { objectState: "closed" } })), { outcome: "inbox", rule: "d", pierced: false });
  for (const relation of APP_AGENT_EVENT_RELATIONS) {
    const decision = pick(decide({ topic: "followed", event: { objectState: "closed", relation } }));
    if (relation === "author") assert.deepEqual(decision, { outcome: "wake", rule: "e", pierced: false }, relation);
    else if (relation === "mentioned") assert.deepEqual(decision, { outcome: "wake", rule: "b", pierced: true }, relation);
    else assert.deepEqual(decision, { outcome: "wake", rule: "e", pierced: true }, relation);
  }
});

function pick(decision: AppWakeDecision): Pick<AppWakeDecision, "outcome" | "rule" | "pierced"> {
  return { outcome: decision.outcome, rule: decision.rule, pierced: decision.pierced };
}
