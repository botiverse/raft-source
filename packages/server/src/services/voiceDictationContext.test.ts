import { describe, expect, it } from "vitest";
import {
  VOICE_DICTATION_CONTEXT_LIMITS,
  VOICE_DICTATION_FIXED_GLOSSARY,
  VOICE_DICTATION_HOTWORD_LIMITS,
} from "@botiverse/raft-shared";
import { buildVoiceDictationHints } from "./voiceDictationContext";

describe("voice dictation context & hotwords builder", () => {
  it("keeps the fixed Raft glossary within 40 entries and 20 chars each", () => {
    expect(VOICE_DICTATION_FIXED_GLOSSARY.length).toBeLessThanOrEqual(40);
    for (const term of VOICE_DICTATION_FIXED_GLOSSARY) {
      expect(term.length).toBeGreaterThanOrEqual(1);
      expect(term.length).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxLength);
    }
    const { hot, context } = buildVoiceDictationHints({ hasConversation: false });
    expect(Object.keys(hot).length).toBe(VOICE_DICTATION_FIXED_GLOSSARY.length);
    for (const term of VOICE_DICTATION_FIXED_GLOSSARY) {
      expect(hot[term]).toBe(4);
    }
    expect(context).toBeUndefined();
  });

  it("never trims the fixed glossary when conversation terms exceed 100 entries or 3.5 KiB", () => {
    const manyMembers = Array.from({ length: 140 }, (_, i) => ({
      name: `member_${String(i).padStart(3, "0")}_longname`,
      displayName: `成员昵称_${String(i).padStart(3, "0")}`,
    }));
    const manyTasks = Array.from({ length: 30 }, (_, i) =>
      `TaskTitle_${i} with very long description segment_${i} beyond_twenty_characters_identifier_${i}`,
    );
    const { hot, context } = buildVoiceDictationHints({
      hasConversation: true,
      serverName: "RaftProd",
      channelName: "wg-runtime-form",
      members: manyMembers,
      unfinishedTaskTitles: manyTasks,
      recentMessages: [
        { speaker: "ActiveSpeaker", content: "Let's check joint channel dictation." },
        { speaker: "ActiveSpeaker", content: "Also verify ScopeDB callback." },
        { speaker: "SecondSpeaker", content: "Sounds good!" },
      ],
    });

    const hotKeys = Object.keys(hot);
    expect(hotKeys.length).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxCount);
    expect(Buffer.byteLength(JSON.stringify(hot), "utf8")).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxBytes);
    for (const key of hotKeys) {
      expect(key.length).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxLength);
    }
    // Every fixed glossary entry must survive trimming.
    for (const fixed of VOICE_DICTATION_FIXED_GLOSSARY) {
      expect(hot[fixed]).toBe(4);
    }
    // Recent speakers get top weight (5) and appear before tail members.
    expect(hot.ActiveSpeaker).toBe(5);
    expect(hot.SecondSpeaker).toBe(5);
    expect(hot["wg-runtime-form"]).toBe(5);

    // Context respects all holt-live limits.
    expect(context).toBeDefined();
    expect(context!.general!.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxGeneral);
    for (const item of context!.general!) {
      expect(item.key.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxGeneralKeyLength);
      expect(item.value.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxGeneralValueLength);
    }
    expect(context!.text!.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTextLength);
    expect(context!.text).toContain("ActiveSpeaker: Let's check joint channel dictation.");
    expect(context!.terms!.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTerms);
    for (const term of context!.terms!) {
      expect(term.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTermLength);
    }
  });

  it("prioritizes current and unfinished task titles ahead of large channel member rosters", () => {
    const manyMembers = Array.from({ length: 80 }, (_, i) => ({
      name: `roster_${String(i).padStart(2, "0")}`,
      displayName: `RosterMember_${String(i).padStart(2, "0")}`,
    }));
    const { hot, context } = buildVoiceDictationHints({
      hasConversation: true,
      serverName: "RaftProd",
      channelName: "proj-frontend",
      currentTaskTitle: "RefineContextOrder",
      unfinishedTaskTitles: ["ThreadRootHint", "QuotaTelemetry"],
      members: manyMembers,
      recentMessages: [{ speaker: "Kate", content: "Checking dictation terms." }],
    });

    expect(hot.RefineContextOrder).toBe(4);
    expect(hot.ThreadRootHint).toBe(3);
    expect(hot.QuotaTelemetry).toBe(3);

    const terms = context?.terms ?? [];
    const currentTaskIdx = terms.indexOf("RefineContextOrder");
    const unfinishedTaskIdx = terms.indexOf("ThreadRootHint");
    const firstMemberIdx = terms.indexOf("RosterMember_00");
    expect(currentTaskIdx).toBeGreaterThanOrEqual(0);
    expect(unfinishedTaskIdx).toBeGreaterThan(currentTaskIdx);
    expect(firstMemberIdx).toBeGreaterThan(unfinishedTaskIdx);
    expect(currentTaskIdx).toBeLessThan(60);
    expect(unfinishedTaskIdx).toBeLessThan(60);
  });

  it("includes threadRootMessage on empty threads and reserves it ahead of newest replies when over 2000 chars", () => {
    const emptyThread = buildVoiceDictationHints({
      hasConversation: true,
      channelName: "raft-botiverse-deployment",
      threadRootMessage: {
        speaker: "RootAuthor",
        content: "Kickoff thread about DictationQuota DO failover and holt-live v2.",
      },
      recentMessages: [],
    });
    expect(emptyThread.hot.RootAuthor).toBe(5);
    expect(emptyThread.context?.text).toBe(
      "RootAuthor: Kickoff thread about DictationQuota DO failover and holt-live v2.",
    );

    const manyReplies = Array.from({ length: 20 }, (_, i) => ({
      speaker: `ReplyUser${i}`,
      content: `reply_${String(i).padStart(2, "0")} ` + "y".repeat(180),
    }));
    const longThread = buildVoiceDictationHints({
      hasConversation: true,
      channelName: "raft-botiverse-deployment",
      threadRootMessage: {
        speaker: "RootAuthor",
        content: "Root anchor topic: DictationQuota settlement.",
      },
      recentMessages: manyReplies,
    });
    const text = longThread.context?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTextLength);
    expect(text.startsWith("RootAuthor: Root anchor topic: DictationQuota settlement.\n")).toBe(true);
    expect(text).toContain("reply_19");
    expect(text).not.toContain("reply_00");
  });

  it("keeps the newest messages when recent conversation text exceeds 2000 chars", () => {
    const recentMessages = Array.from({ length: 20 }, (_, i) => ({
      speaker: `User${i}`,
      content: `msg_${String(i).padStart(2, "0")} ` + "x".repeat(180),
    }));
    const { context } = buildVoiceDictationHints({
      hasConversation: true,
      channelName: "general",
      recentMessages,
    });
    expect(context?.text).toBeDefined();
    expect(context!.text!.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTextLength);
    expect(context!.text).toContain("msg_19");
    expect(context!.text).not.toContain("msg_00");
  });

  it("labels DMs as conversation=DM without emitting synthetic DM channel names as hotwords", () => {
    const { hot, context } = buildVoiceDictationHints({
      hasConversation: true,
      isDm: true,
      serverName: "RaftProd",
      channelName: "dm-a1b2c3d4",
      unfinishedTaskTitles: ["FollowUpTask"],
      members: [{ name: "alice", displayName: "Alice Chen" }],
      recentMessages: [{ speaker: "Alice Chen", content: "Let's ship voice dictation." }],
    });
    expect(hot.Raft).toBe(4);
    expect(hot["Alice Chen"]).toBe(5);
    expect(hot["dm-a1b2c3d4"]).toBeUndefined();
    expect(hot.FollowUpTask).toBe(3);
    expect(context?.text).toContain("Alice Chen: Let's ship voice dictation.");
    expect(context?.general).toContainEqual({ key: "conversation", value: "DM" });
    expect(context?.general).toContainEqual({ key: "task", value: "FollowUpTask" });
  });

  it("ranks vocabulary as fixed glossary > speakers/channel/server/tasks > caller contactHints > remaining channel members", () => {
    const manyMembers = Array.from({ length: 120 }, (_, i) => ({
      name: `member_${String(i).padStart(3, "0")}`,
      displayName: `Roster_${String(i).padStart(3, "0")}`,
    }));
    const contactHints = [
      "ContactAlpha",
      "ContactBeta",
      "contactalpha", // case-insensitive dup dropped
      "Multiline\nContact\u200B",
      "x".repeat(65), // > 64 code points dropped
    ];
    const { hot, context } = buildVoiceDictationHints({
      hasConversation: true,
      serverName: "RaftProd",
      channelName: "wg-call",
      currentTaskTitle: "DictationDraftCtx",
      unfinishedTaskTitles: ["UnfinishedTopic"],
      members: manyMembers,
      recentMessages: [{ speaker: "RecentSpeaker", content: "Checking dictation hints." }],
      draftBefore: "  Hello\u0000\u200B\nworld  ",
      draftAfter: "\r\n下一段\u0000\u200B\t内容  ",
      contactHints,
    });

    // Fixed glossary + conversation terms + caller contactHints all present in hot & ranked ahead of tail members.
    expect(hot.Raft).toBe(4);
    expect(hot.RecentSpeaker).toBe(5);
    expect(hot["wg-call"]).toBe(5);
    expect(hot.DictationDraftCtx).toBe(4);
    expect(hot.UnfinishedTopic).toBe(3);
    expect(hot.ContactAlpha).toBe(4);
    expect(hot.ContactBeta).toBe(4);
    expect(hot["Multiline Contact"]).toBe(4);

    const hotKeys = Object.keys(hot);
    expect(hotKeys.length).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxCount);
    expect(Buffer.byteLength(JSON.stringify(hot), "utf8")).toBeLessThanOrEqual(VOICE_DICTATION_HOTWORD_LIMITS.maxBytes);
    expect(hotKeys.indexOf("RecentSpeaker")).toBeLessThan(hotKeys.indexOf("ContactAlpha"));
    expect(hotKeys.indexOf("UnfinishedTopic")).toBeLessThan(hotKeys.indexOf("ContactAlpha"));
    expect(hotKeys.indexOf("ContactAlpha")).toBeLessThan(hotKeys.indexOf("Roster_000"));

    const terms = context?.terms ?? [];
    expect(terms.length).toBeLessThanOrEqual(VOICE_DICTATION_CONTEXT_LIMITS.maxTerms);
    expect(terms.indexOf("Raft")).toBeLessThan(terms.indexOf("RecentSpeaker"));
    expect(terms.indexOf("RecentSpeaker")).toBeLessThan(terms.indexOf("UnfinishedTopic"));
    expect(terms.indexOf("UnfinishedTopic")).toBeLessThan(terms.indexOf("ContactAlpha"));
    expect(terms.indexOf("ContactAlpha")).toBeLessThan(terms.indexOf("Roster_000"));

    expect(context?.draft_before).toBe("Hello\nworld");
    expect(context?.draft_after).toBe("\n下一段\t内容");
    expect(context?.contact_hints).toEqual(["ContactAlpha", "ContactBeta", "Multiline Contact"]);
  });

  it("attaches caller draft_before, draft_after, and contact_hints even when hasConversation is false (global/denied scope)", () => {
    const draftOnly = buildVoiceDictationHints({
      hasConversation: false,
      draftBefore: "Unsent prefix before cursor",
    });
    expect(Object.keys(draftOnly.hot).length).toBe(VOICE_DICTATION_FIXED_GLOSSARY.length);
    expect(draftOnly.context).toEqual({
      draft_before: "Unsent prefix before cursor",
    });

    const draftAfterOnly = buildVoiceDictationHints({
      hasConversation: false,
      draftAfter: "方案有没有问题",
    });
    expect(Object.keys(draftAfterOnly.hot).length).toBe(VOICE_DICTATION_FIXED_GLOSSARY.length);
    expect(draftAfterOnly.context).toEqual({
      draft_after: "方案有没有问题",
    });

    const whitespaceDraftAfter = buildVoiceDictationHints({
      hasConversation: false,
      draftAfter: "   \n  ",
    });
    expect(whitespaceDraftAfter.context).toBeUndefined();

    const withAll = buildVoiceDictationHints({
      hasConversation: false,
      draftBefore: "Draft before",
      draftAfter: "\nNext paragraph",
      contactHints: ["LocalPeer", "wg-call"],
    });
    expect(withAll.hot.Raft).toBe(4);
    expect(withAll.hot.LocalPeer).toBe(4);
    expect(withAll.hot["wg-call"]).toBe(4);
    expect(withAll.context?.general).toBeUndefined();
    expect(withAll.context?.text).toBeUndefined();
    expect(withAll.context?.draft_before).toBe("Draft before");
    expect(withAll.context?.draft_after).toBe("\nNext paragraph");
    expect(withAll.context?.contact_hints).toEqual(["LocalPeer", "wg-call"]);
    expect(withAll.context?.terms).toContain("Raft");
    expect(withAll.context?.terms).toContain("LocalPeer");
    expect(withAll.context?.terms?.indexOf("Raft")).toBeLessThan(withAll.context?.terms?.indexOf("LocalPeer") ?? -1);
  });
});
