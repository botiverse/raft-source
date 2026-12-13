import assert from "node:assert/strict";
import { NAME_MAX_LENGTH, validateNameReason } from "@botiverse/raft-shared";
import { BUILD_CHANNEL_MAX_ATTEMPTS, DEFAULT_BUILD_CAPABILITIES, buildChannelName, buildRequestText } from "../src/features/apps/buildYourOwn";

// Build your own (#wg-apps-ux:#54): the channel the build happens in and the request posted there.

test("the build channel is build- and the first words that say something, lowercased, a valid channel name", () => {
  const feishu = "We use Feishu for calendars and docs. Agents should check people's calendars, and read and write Feishu docs.";
  assert.equal(buildChannelName(feishu), "build-use-feishu-calendars");
  assert.equal(buildChannelName("  Deploy   status!! "), "build-deploy-status");
  // Any script: channel names take letters, so a sentence without spaces is cut, not dropped.
  const zh = buildChannelName("我们用飞书管日历和文档，Agent 要能查大家的日历，读写飞书文档");
  assert.ok(zh.startsWith("build-我们用飞书管日历和文档"), zh);
  // Nothing usable: build-app.
  assert.equal(buildChannelName("!!!"), "build-app");
  assert.equal(buildChannelName("an app for the team"), "build-team");
  for (const text of [feishu, "x".repeat(80), "我".repeat(80), "a b c d e f g h i j k l m n o p q r s t u v w x y z"]) {
    for (const attempt of [1, BUILD_CHANNEL_MAX_ATTEMPTS]) {
      const name = buildChannelName(text, attempt);
      assert.ok(name.length <= NAME_MAX_LENGTH, `${name} is longer than ${NAME_MAX_LENGTH}`);
      assert.equal(validateNameReason(name), null, `${name} is not a valid channel name`);
    }
  }
});

test("a later clause in a script without spaces keeps its first characters; a later English word that doesn't fit is left out", () => {
  // The staging example: the third "word" is a whole clause and used to be dropped.
  const zh = "每天早上把 #general 里没回复的问题汇总给我";
  assert.equal(buildChannelName(zh), "build-每天早上把-general-里没回复的问题汇总给");
  const ja = "毎週金曜日に #release チャンネルの未完了タスクをまとめて送ってください";
  assert.equal(buildChannelName(ja), "build-毎週金曜日に-release-チャンネルの未完了");
  assert.equal(buildChannelName("Summarize unanswered questions from general every morning and send them to me"), "build-summarize-unanswered");
  // Fewer than two characters of room: the clause is left out.
  assert.equal(buildChannelName("abcdefghij klmnopqrstuv 汇总给我"), "build-abcdefghij-klmnopqrstuv");
  for (const text of [zh, ja]) {
    for (const attempt of [2, BUILD_CHANNEL_MAX_ATTEMPTS]) {
      const name = buildChannelName(text, attempt);
      assert.equal(name, `${buildChannelName(text)}-${attempt}`);
      assert.ok(name.length <= NAME_MAX_LENGTH, `${name} is longer than ${NAME_MAX_LENGTH}`);
      assert.equal(validateNameReason(name), null, `${name} is not a valid channel name`);
    }
  }
});

test("a taken name moves to -2, -3 …", () => {
  assert.equal(buildChannelName("Deploy status", 2), "build-deploy-status-2");
  assert.equal(buildChannelName("Deploy status", BUILD_CHANNEL_MAX_ATTEMPTS), `build-deploy-status-${BUILD_CHANNEL_MAX_ATTEMPTS}`);
});

test("the request @mentions the agent, says what to build and with what, and asks for the registration to approve", () => {
  const text = buildRequestText("builder", "  Check people's calendars.\n", DEFAULT_BUILD_CAPABILITIES);
  assert.equal(text, [
    "@builder please build a Raft App for this server: Check people's calendars.",
    "",
    "Capabilities to start with: people sign in with Raft; agents can use it; it shows previews of its links. Ask me here if anything is unclear, then prepare its registration with `raft integration app prepare` so I can approve it.",
  ].join("\n"));
  assert.match(buildRequestText("builder", "x", []), /Capabilities to start with: none yet, suggest what it needs\./u);
  assert.match(buildRequestText("builder", "x", ["cards"]), /Capabilities to start with: it posts cards with buttons in chat\./u);
});
