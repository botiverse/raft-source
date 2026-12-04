import { strict as assert } from "node:assert";

import { activityLiveUnread, messageCountsAsUnreadActivity, peopleActivityRowMessage, peopleRowMessageMoves } from "./activityUnreadPredicate";

test("a message counts as unread activity unless counts_unread is false or its subtype is noise", () => {
  assert.equal(messageCountsAsUnreadActivity({}, "user"), true, "an older event without the field counts");
  assert.equal(messageCountsAsUnreadActivity({ countsUnread: true, systemSubtype: "channel.agent_membership" }, "user"), true);
  assert.equal(messageCountsAsUnreadActivity({ countsUnread: false, systemSubtype: "channel.agent_membership" }, "user"), false);
  assert.equal(messageCountsAsUnreadActivity({ countsUnread: true, systemSubtype: "task.deleted_summary" }, "user"), false, "old noise rows still carry true");
});

test("an agents-only kind is never a person's unread activity; an agent's, as its row says", () => {
  const hint = { countsUnread: true, systemSubtype: "agent.server_role_hint" };
  assert.equal(messageCountsAsUnreadActivity(hint, "user"), false);
  assert.equal(messageCountsAsUnreadActivity(hint, "agent"), true);
  // An old unfollow row (counts_unread default true) stays noise for agents too.
  assert.equal(messageCountsAsUnreadActivity({ countsUnread: true, systemSubtype: "channel.self_unfollow_thread" }, "agent"), false);
});

test("a history-only live message does not count on a row; a mention of the viewer still lights the @", () => {
  const viewer = { type: "user" as const, id: "u1" };
  const message = {
    senderType: "user", senderId: "system", messageType: "system" as const,
    causalActorType: "user", causalActorId: "u2", systemSubtype: "channel.agent_membership",
    countsUnread: false, mentions: [{ type: "user", id: "u1" }],
  };
  for (const rowKind of ["channel", "thread"] as const) {
    assert.deepEqual(activityLiveUnread(message, viewer, { rowKind }), { counts: false, mention: true, moves: true }, rowKind);
    assert.equal(activityLiveUnread({ ...message, countsUnread: true }, viewer, { rowKind }).counts, true, rowKind);
  }
});

test("step 2c: a line quiet for people is not a person's unread activity; an agent's, as counts_unread says", () => {
  const claim = { countsUnread: true, quietForPeople: true, systemSubtype: "task.lifecycle_thread" };
  assert.equal(messageCountsAsUnreadActivity(claim, "user"), false);
  assert.equal(messageCountsAsUnreadActivity(claim, "agent"), true, "agents never read quietForPeople");
  assert.equal(messageCountsAsUnreadActivity({ ...claim, quietForPeople: false }, "user"), true, "flag off / an older row");
  assert.equal(messageCountsAsUnreadActivity({ countsUnread: true, systemSubtype: "task.lifecycle_thread" }, "user"), true, "an event without the field");
});

test("step 2c: peopleActivityRowMessage, the people predicate: own, a personal mention, or a kind that counts for people", () => {
  const claim = { senderType: "user", senderId: "system", countsUnread: true, quietForPeople: true, systemSubtype: "task.lifecycle_thread", mentions: [] };
  assert.equal(peopleActivityRowMessage(claim, "u1"), false, "a quiet line does not move, preview or revive the row");
  assert.equal(peopleActivityRowMessage({ ...claim, mentions: [{ type: "user", id: "u1" }] }, "u1"), true, "unless it mentions the person");
  assert.equal(peopleActivityRowMessage({ ...claim, mentions: [{ type: "agent", id: "u1" }] }, "u1"), false, "an agent with the same id is not the person");
  assert.equal(peopleActivityRowMessage({ ...claim, mentions: [{ type: "user", id: "u2" }] }, "u1"), false, "a mention of someone else");
  assert.equal(peopleActivityRowMessage({ ...claim, quietForPeople: false }, "u1"), true, "flag off");
  assert.equal(peopleActivityRowMessage({ senderType: "user", senderId: "u1", countsUnread: false, systemSubtype: null }, "u1"), true, "the person's own message");
  assert.equal(peopleActivityRowMessage({ senderType: "agent", senderId: "a1", systemSubtype: null }, "u1"), true, "someone else's chat");
  assert.equal(peopleActivityRowMessage({ senderType: "user", senderId: "system", countsUnread: true, systemSubtype: "agent.server_role_hint" }, "u1"), false, "an agents-only kind");
  assert.equal(peopleActivityRowMessage({ senderType: "user", senderId: "system", countsUnread: false, systemSubtype: "channel.rename" }, "u1"), false, "a history-only notice");
});

test("step 2c: on a person's task row only activity for them moves it; a quiet line stays, unless it mentions them", () => {
  const viewer = { type: "user" as const, id: "u1" };
  const claim = {
    senderType: "user", senderId: "system", messageType: "system" as const, causalActorType: "agent", causalActorId: "a1",
    systemSubtype: "task.lifecycle_thread", countsUnread: true, quietForPeople: true, mentions: [],
  };
  assert.deepEqual(activityLiveUnread(claim, viewer, { rowKind: "task" }), { counts: false, mention: false, moves: false }, "a quiet claim line");
  assert.equal(activityLiveUnread(claim, viewer, { rowKind: "task", readOnArrival: true }).moves, false, "read as it arrives: still not activity");
  assert.deepEqual(
    activityLiveUnread({ ...claim, mentions: [{ type: "user", id: "u1" }] }, viewer, { rowKind: "task" }),
    { counts: false, mention: true, moves: true },
    "a quiet line that mentions the viewer does what a mention does",
  );
  assert.equal(activityLiveUnread({ ...claim, quietForPeople: false }, viewer, { rowKind: "task" }).moves, true, "flag off / an older row");
  assert.equal(activityLiveUnread({ senderType: "agent", senderId: "a1", messageType: "chat", systemSubtype: null }, viewer, { rowKind: "task" }).moves, true, "a chat message");
  assert.equal(activityLiveUnread(claim, viewer, { rowKind: "thread" }).moves, false, "#319: thread rows follow the same quiet-line rule");
  assert.equal(activityLiveUnread(claim, { type: "agent", id: "a2" }, { rowKind: "task" }).moves, true, "an agent's row never reads quietForPeople");
});

test("#319: a quiet line leaves every kind of person's row in place unless it mentions them; agents' rows and flag-off rows move as before", () => {
  const viewer = { type: "user" as const, id: "u1" };
  const quiet = { senderType: "user", senderId: "system", messageType: "system" as const, causalActorType: "agent", causalActorId: "a1", countsUnread: true, quietForPeople: true, systemSubtype: "task.created_summary", mentions: [] };
  for (const rowKind of ["task", "thread", "channel", "dm"] as const) {
    assert.equal(peopleRowMessageMoves(quiet, "u1", rowKind, false), false, `${rowKind}: a quiet line`);
    assert.equal(activityLiveUnread(quiet, viewer, { rowKind }).moves, false, `${rowKind}: live`);
    assert.equal(peopleRowMessageMoves({ ...quiet, mentions: [{ type: "user", id: "u1" }] }, "u1", rowKind, false), true, `${rowKind}: mentioning the reader`);
    assert.equal(peopleRowMessageMoves({ ...quiet, quietForPeople: false }, "u1", rowKind, false), true, `${rowKind}: flag off`);
    assert.equal(peopleRowMessageMoves({ ...quiet, quietForPeople: undefined }, "u1", rowKind, false), true, `${rowKind}: an older event`);
    assert.equal(activityLiveUnread(quiet, { type: "agent", id: "a2" }, { rowKind }).moves, true, `${rowKind}: an agent's row`);
  }
  // Only task rows take the whole people predicate: a history-only notice or
  // a noise subtype still moves a thread or channel row (agreed contract cases).
  const historyOnly = { senderType: "user", senderId: "system", countsUnread: false, systemSubtype: "channel.rename", mentions: [] };
  assert.equal(peopleRowMessageMoves(historyOnly, "u1", "task", false), false);
  for (const rowKind of ["thread", "channel", "dm"] as const) {
    assert.equal(peopleRowMessageMoves(historyOnly, "u1", rowKind, false), true, rowKind);
    assert.equal(peopleRowMessageMoves({ ...historyOnly, countsUnread: true, systemSubtype: "task.deleted_summary" }, "u1", rowKind, false), true, rowKind);
  }
  // The mute still decides first on a channel or DM row.
  assert.equal(activityLiveUnread({ ...quiet, mentions: [{ type: "user", id: "u1" }] }, viewer, { rowKind: "channel", activityMuted: true }).moves, false);
});

test("#321: with people_activity_rows_v0 (fullRule) a person's thread, channel and DM rows follow the whole people predicate, as task rows", () => {
  const viewer = { type: "user" as const, id: "u1" };
  const agent = { type: "agent" as const, id: "a2" };
  const on = { peopleActivityRows: true };
  const system = { senderType: "user", senderId: "system", messageType: "system" as const, causalActorType: "user", causalActorId: "u2", mentions: [] };
  const historyOnly = { ...system, countsUnread: false, systemSubtype: "channel.rename" };
  const agentOnly = { ...system, countsUnread: true, systemSubtype: "agent.server_role_hint" };
  const noise = { ...system, countsUnread: true, systemSubtype: "task.deleted_summary" };
  const unfollow = { ...system, countsUnread: true, systemSubtype: "channel.self_unfollow_thread" };
  const quiet = { ...system, countsUnread: true, quietForPeople: true, systemSubtype: "task.created_summary" };
  const ordinary = { ...system, countsUnread: true, systemSubtype: "channel.agent_membership" };
  const chat = { senderType: "agent", senderId: "a1", messageType: "chat" as const, systemSubtype: null, mentions: [] };
  const own = { senderType: "user", senderId: "u1", messageType: "chat" as const, systemSubtype: null, countsUnread: false, mentions: [] };
  const mentioning = { ...historyOnly, mentions: [{ type: "user", id: "u1" }] };
  for (const rowKind of ["thread", "channel", "dm"] as const) {
    for (const [name, message] of [["history-only", historyOnly], ["agents-only", agentOnly], ["noise", noise], ["self-unfollow noise", unfollow], ["quiet", quiet]] as const) {
      assert.equal(peopleRowMessageMoves(message, "u1", rowKind, true), false, `${rowKind} on: ${name} stays`);
      assert.equal(activityLiveUnread(message, viewer, { rowKind }, on).moves, false, `${rowKind} on, live: ${name} stays`);
      // Flag off: exactly #17075 (only a quiet line stays).
      assert.equal(peopleRowMessageMoves(message, "u1", rowKind, false), name !== "quiet", `${rowKind} off: ${name}`);
      assert.equal(activityLiveUnread(message, viewer, { rowKind }).moves, name !== "quiet", `${rowKind} off, live: ${name}`);
      // Agents' rows never take the people rule.
      assert.equal(activityLiveUnread(message, agent, { rowKind }, on).moves, true, `${rowKind} on: an agent's row, ${name}`);
    }
    for (const [name, message] of [["a personal mention", mentioning], ["their own message", own], ["an ordinary line", ordinary], ["a chat message", chat]] as const) {
      assert.equal(peopleRowMessageMoves(message, "u1", rowKind, true), true, `${rowKind} on: ${name} moves`);
      assert.equal(peopleRowMessageMoves(message, "u1", rowKind, false), true, `${rowKind} off: ${name} moves`);
    }
    // The flag changes `moves` only: counts and the @ as before.
    const offVerdict = activityLiveUnread(mentioning, viewer, { rowKind });
    const onVerdict = activityLiveUnread(mentioning, viewer, { rowKind }, on);
    assert.deepEqual({ ...onVerdict, moves: offVerdict.moves }, offVerdict, `${rowKind}: counts and mention unchanged`);
    assert.deepEqual({ ...activityLiveUnread(historyOnly, viewer, { rowKind }, on), moves: true }, activityLiveUnread(historyOnly, viewer, { rowKind }), `${rowKind}: only moves differs`);
  }
  // Task rows: the people predicate in both states.
  for (const message of [historyOnly, agentOnly, noise, quiet, mentioning, own, ordinary, chat]) {
    assert.equal(peopleRowMessageMoves(message, "u1", "task", true), peopleRowMessageMoves(message, "u1", "task", false));
    assert.equal(activityLiveUnread(message, viewer, { rowKind: "task" }, on).moves, activityLiveUnread(message, viewer, { rowKind: "task" }).moves);
  }
  // The mute still decides first on a channel or DM row.
  assert.equal(activityLiveUnread(mentioning, viewer, { rowKind: "channel", activityMuted: true }, on).moves, false);
});
