import assert from "node:assert/strict";

import { parsePhoneHeadOrder, phoneHeadFold, phoneHeadPrimary, shownOwnActions } from "../src/components/layout/headFit";
import type { PhoneHeadAction } from "../src/components/layout/headFit";

// #189 rule 6 (#proj-raft-ui:#189, the prototype's headModel): a column's head always fits it. The title keeps 56px
// (it ellipsizes past that); the column's own actions fold into ⋯ where the rest doesn't fit, the last first; ⋯,
// Expand and Close never fold, and ⋯ is counted only where it has something in it.

const head = (width: number, own: number[], over: Partial<Parameters<typeof shownOwnActions>[0]> = {}) =>
  shownOwnActions({ width, lead: 0, own, controls: 2, menuItems: 0, ...over });

test("with room every own action is a button; a head not measured yet shows them all", () => {
  assert.equal(head(400, [32]), 1);
  assert.equal(head(0, [32, 32, 32]), 3);
});

test("Tasks at 160: New Task goes into ⋯; Expand and Close stay", () => {
  // 160 - 20 - 13 - 56 = 71 of room: New Task, Expand and Close need 32 * 3 + 8 = 104.
  assert.equal(head(160, [32]), 0);
  // At 205 (136 of room): New Task (32) and ⋯ is not needed: 32 * 3 + 8 = 104 fits.
  assert.equal(head(205, [32]), 1);
});

test("the last folds first, and ⋯ counts once something is in it", () => {
  // Three own actions, Expand and Close: 5 * 32 + 16 = 176. Folding one adds ⋯, still 5 buttons: a px short of 176
  // two fold, and the third at 140.
  assert.equal(head(265, [32, 32, 32]), 3);
  assert.equal(head(264, [32, 32, 32]), 1);
  assert.equal(head(229, [32, 32, 32]), 1);
  assert.equal(head(228, [32, 32, 32]), 0);
  // A menu with commands of its own (Move Left) is there anyway.
  assert.equal(head(265, [32, 32, 32], { menuItems: 1 }), 2);
});

test("Back or a fold chevron before the title, and tabs in its place, take their room", () => {
  assert.equal(head(205, [32], { lead: 1 }), 0);
  assert.equal(head(270, [32], { tabs: true }), 1);
  assert.equal(head(250, [32], { tabs: true }), 0);
});

test("#286: what the content needs beside the title (an Artifact's readers) takes its room too", () => {
  assert.equal(head(205, [32]), 1);
  assert.equal(head(205, [32], { content: 40 }), 0);
  assert.equal(head(245, [32], { content: 40 }), 1);
});

test("a phone's conversation head: Search and ⋯ whatever it has, so all but Search fold; a head of two keeps both", () => {
  // Search, Tasks, Files, Settings (a channel, a human DM, a Lounge): Tasks, Files and Settings in ⋯.
  assert.equal(phoneHeadFold(4), 3);
  // An agent DM with Call: Call folds too, the head has room for two buttons beside Back and the name.
  assert.equal(phoneHeadFold(5), 4);
  // Search and Settings alone need no ⋯.
  assert.equal(phoneHeadFold(2), 0);
  assert.equal(phoneHeadFold(3), 2);
});

test("why a phone's head is not measured: the desktop arithmetic (32px buttons) folds nothing at 360, 390 or 430", () => {
  // Back, Search, Tasks, Files, Settings at 360: 360 - 13 - 13 - 40 - 56 = 238 of room for 4 * 32 + 12 = 140, so nothing
  // folds. On a phone each button is 44px and a pushed page's head has two: the phone's rule is phoneHeadFold, not this.
  for (const width of [360, 390, 430]) assert.equal(head(width, [32, 32, 32, 32], { lead: 1, controls: 0 }), 4);
});

test("mobile_phone_header_action_v0's variant, read as the App reads it: an order of names, trimmed, any case, each once, none ends it", () => {
  assert.deepEqual(parsePhoneHeadOrder("tasks,details"), ["tasks", "details"]);
  // The App's own case (ThreadConversationHeadActionsTest): unknown names skipped, a repeat counted once.
  assert.deepEqual(parsePhoneHeadOrder(" Tasks , unknown , SEARCH , tasks "), ["tasks", "search"]);
  assert.deepEqual(parsePhoneHeadOrder("settings,call"), ["details", "call"]);
  assert.deepEqual(parsePhoneHeadOrder("files,none,tasks"), ["files", "none"]);
  // No variant, or none the head knows: no order, so Search as before.
  for (const variant of [null, undefined, "", "  ", "members,,"]) assert.deepEqual(parsePhoneHeadOrder(variant), [], String(variant));
});

test("the phone head's one button beside ⋯: the first in the order the head has; Details where it has no Tasks; none leaves ⋯ alone", () => {
  const order = parsePhoneHeadOrder("tasks,details");
  const all: PhoneHeadAction[] = ["search", "tasks", "files", "details"];
  // A channel the viewer may write tasks in, a DM, a Lounge (fold 3); an agent DM with Call (fold 4).
  assert.equal(phoneHeadPrimary(order, all, phoneHeadFold(4)), "tasks");
  assert.equal(phoneHeadPrimary(order, ["search", "call", "tasks", "files", "details"], phoneHeadFold(5)), "tasks");
  // A public channel read without joining it: no Tasks in its head, so Details.
  assert.equal(phoneHeadPrimary(order, ["search", "files", "details"], phoneHeadFold(4)), "details");
  // Nothing in the order there, or Search named first: null, Search as before.
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("call"), all, phoneHeadFold(4)), null);
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("search,tasks"), all, phoneHeadFold(4)), null);
  assert.equal(phoneHeadPrimary([], all, phoneHeadFold(4)), null);
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("call,none,tasks"), all, phoneHeadFold(4)), "none");
});

test("a phone head of two (Search and Details, nothing folds): it keeps both, unless the order reaches none, which puts both in ⋯ as the App does", () => {
  const two: PhoneHeadAction[] = ["search", "details"];
  assert.equal(phoneHeadFold(2), 0);
  for (const variant of ["tasks,details", "details", "search", ""]) assert.equal(phoneHeadPrimary(parsePhoneHeadOrder(variant), two, phoneHeadFold(2)), null, variant);
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("none"), two, phoneHeadFold(2)), "none");
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("tasks,none,details"), two, phoneHeadFold(2)), "none");
  // A name the head has, before none: that one, as on any head.
  assert.equal(phoneHeadPrimary(parsePhoneHeadOrder("details,none"), two, phoneHeadFold(2)), null);
});
