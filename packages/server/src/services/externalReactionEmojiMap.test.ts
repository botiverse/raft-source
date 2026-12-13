import assert from "node:assert/strict";

import {
  externalReactionFromFeishu,
  externalReactionFromSlack,
  externalReactionToFeishu,
  externalReactionToSlack,
} from "./externalReactionEmojiMap";

test("versioned standard reaction mapping round-trips base and skin-tone emoji", () => {
  assert.deepEqual(externalReactionToSlack("👍"), {
    canonicalEmoji: "👍",
    providerReactionKey: "thumbsup",
    mappingRevision: 2,
  });
  assert.deepEqual(externalReactionFromSlack("+1"), {
    canonicalEmoji: "👍",
    providerReactionKey: "thumbsup",
    mappingRevision: 2,
  });
  assert.deepEqual(externalReactionToSlack("👍🏽"), {
    canonicalEmoji: "👍🏽",
    providerReactionKey: "thumbsup::skin-tone-4",
    mappingRevision: 2,
  });
  assert.deepEqual(externalReactionFromSlack("thumbsup::skin-tone-4"), {
    canonicalEmoji: "👍🏽",
    providerReactionKey: "thumbsup::skin-tone-4",
    mappingRevision: 2,
  });
});

test("custom names, unknown Unicode, and invalid tone combinations stay unsupported", () => {
  assert.equal(externalReactionFromSlack("workspace_party_parrot"), null);
  assert.equal(externalReactionToSlack("🔥🏾"), null);
  assert.equal(externalReactionFromSlack("heart::skin-tone-2"), null);
});

test("standard reactions and their aliases identify the same Slack and Raft reaction", () => {
  for (const [name, emoji, canonical] of [
    ["laughing", "😆", "laughing"],
    ["satisfied", "😆", "laughing"],
    ["raised_hands", "🙌", "raised_hands"],
    ["sob", "😭", "sob"],
    ["raised_hands::skin-tone-4", "🙌🏽", "raised_hands::skin-tone-4"],
    ["handshake::skin-tone-2::skin-tone-6", "🫱🏻‍🫲🏿", "handshake::skin-tone-2::skin-tone-6"],
  ] as const) {
    const expected = { canonicalEmoji: emoji, providerReactionKey: canonical, mappingRevision: 2 };
    assert.deepEqual(externalReactionFromSlack(name), expected);
    assert.deepEqual(externalReactionToSlack(emoji), expected);
  }
});

test("all revision 1 canonical keys keep addressing the same stored reactions", () => {
  for (const [name, emoji] of Object.entries({
    thumbsup: "👍", thumbsdown: "👎", heart: "❤️", joy: "😂", tada: "🎉",
    open_mouth: "😮", cry: "😢", pray: "🙏", eyes: "👀", white_check_mark: "✅",
    fire: "🔥", rocket: "🚀", wave: "👋",
  })) {
    assert.equal(externalReactionToSlack(emoji)?.providerReactionKey, name);
    assert.equal(externalReactionFromSlack(name)?.canonicalEmoji, emoji);
  }
});

test("Feishu stickers map one-to-one to the Unicode Raft stores, and the rest stay unsynced (#81 ③)", () => {
  for (const [emojiType, emoji] of [
    ["THUMBSUP", "👍"], ["ThumbsDown", "👎"], ["OK", "👌"], ["HEART", "❤️"], ["PARTY", "🎉"], ["CRY", "😢"],
    ["CheckMark", "✅"], ["Fire", "🔥"], ["WAVE", "👋"], ["Hundred", "💯"],
  ] as const) {
    const expected = { canonicalEmoji: emoji, providerReactionKey: emojiType, mappingRevision: 2 };
    assert.deepEqual(externalReactionFromFeishu(emojiType), expected);
    assert.deepEqual(externalReactionToFeishu(emoji), expected);
  }
  // The Raft side of every listed sticker is a Raft reaction the Slack map knows too (the same Unicode form).
  for (const emoji of ["👍", "❤️", "🙂", "🎂", "☀️"]) {
    assert.equal(externalReactionToSlack(emoji)?.canonicalEmoji, emoji);
    assert.equal(externalReactionToFeishu(emoji)?.canonicalEmoji, emoji);
  }
  // Feishu's own faces and status stickers, a wrong case, and skin tones on the Raft side are not synced.
  assert.equal(externalReactionFromFeishu("JIAYI"), null);
  assert.equal(externalReactionFromFeishu("StatusInFlight"), null);
  assert.equal(externalReactionFromFeishu("thumbsup"), null);
  assert.equal(externalReactionToFeishu("👍🏽"), null);
  assert.equal(externalReactionToFeishu("🚀"), null);
});
