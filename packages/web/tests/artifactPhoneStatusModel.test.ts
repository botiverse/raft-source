import { describe, expect, test } from "vitest";
import { asArtifactCommentId } from "@botiverse/raft-shared";

import { isPhoneTalkBarLayout, resolvePhoneStatusLine } from "../src/apps/artifacts/artifactPhoneStatusModel";
import type { PhoneStatusInput } from "../src/apps/artifacts/artifactPhoneStatusModel";

const AGENT = { type: "agent" as const, id: "a-juno", displayName: "Juno" };
const HUMAN = { type: "user" as const, id: "u-alice", displayName: "Alice" };
const C1 = asArtifactCommentId("c_00000001-0000-4000-8000-000000000001");
const C2 = asArtifactCommentId("c_00000002-0000-4000-8000-000000000002");

const base = (overrides: Partial<PhoneStatusInput> = {}): PhoneStatusInput => ({
  author: AGENT,
  draftsFailed: false,
  draftsSendFailed: false,
  agentWorking: false,
  agentPublished: null,
  agentReplied: null,
  draftCount: 0,
  sentCommentId: null,
  ...overrides,
});

describe("resolvePhoneStatusLine (#proj-mobile:#366, #proj-mobile msg=625d00a4)", () => {
  test("returns null when nothing applies", () => {
    expect(resolvePhoneStatusLine(base())).toBeNull();
  });

  test("enforces exact priority: drafts-failed > agent working/published/replied > unsent drafts > sent to agent", () => {
    const all = base({
      draftsFailed: true,
      draftsSendFailed: true,
      agentWorking: true,
      agentPublished: { version: 4, note: "Updated", replyCommentId: C2 },
      agentReplied: { commentId: C2 },
      draftCount: 2,
      sentCommentId: C1,
    });
    expect(resolvePhoneStatusLine(all)).toEqual({ kind: "drafts-load-failed" });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false })).toEqual({ kind: "drafts-send-failed" });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false, draftsSendFailed: false })).toEqual({ kind: "agent-working", commentId: C1 });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false, draftsSendFailed: false, agentWorking: false })).toEqual({
      kind: "agent-published",
      version: 4,
      note: "Updated",
      replyCommentId: C2,
    });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false, draftsSendFailed: false, agentWorking: false, agentPublished: null })).toEqual({
      kind: "agent-replied",
      commentId: C2,
    });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false, draftsSendFailed: false, agentWorking: false, agentPublished: null, agentReplied: null })).toEqual({
      kind: "drafts",
      count: 2,
    });
    expect(resolvePhoneStatusLine({ ...all, draftsFailed: false, draftsSendFailed: false, agentWorking: false, agentPublished: null, agentReplied: null, draftCount: 0 })).toEqual({
      kind: "sent",
      commentId: C1,
    });
  });

  test("unsent drafts outrank 'Sent to X' so the Send button stays reachable, then 'Sent to X' shows once drafts clear (DiRenJie msg=00342316)", () => {
    expect(resolvePhoneStatusLine(base({ sentCommentId: C1, draftCount: 1 }))).toEqual({ kind: "drafts", count: 1 });
    expect(resolvePhoneStatusLine(base({ sentCommentId: C1, draftCount: 0 }))).toEqual({ kind: "sent", commentId: C1 });
  });

  test("never shows agent working/published/replied/sent states when the Artifact author is a human", () => {
    expect(resolvePhoneStatusLine(base({
      author: HUMAN,
      agentWorking: true,
      agentPublished: { version: 2, note: null, replyCommentId: null },
      agentReplied: { commentId: C2 },
      sentCommentId: C1,
    }))).toBeNull();
    expect(resolvePhoneStatusLine(base({ author: HUMAN, draftCount: 3 }))).toEqual({ kind: "drafts", count: 3 });
    expect(resolvePhoneStatusLine(base({ author: HUMAN, draftsFailed: true }))).toEqual({ kind: "drafts-load-failed" });
  });
});

describe("isPhoneTalkBarLayout", () => {
  test("enabled only on single-pane phone (never in Desktop mode or hostHead split-pane)", () => {
    expect(isPhoneTalkBarLayout({ phone: true, hostDesktop: false, hostHead: null })).toBe(true);
    expect(isPhoneTalkBarLayout({ phone: true, hostDesktop: true, hostHead: null })).toBe(false);
    expect(isPhoneTalkBarLayout({ phone: true, hostDesktop: false, hostHead: 56 })).toBe(false);
    expect(isPhoneTalkBarLayout({ phone: false, hostDesktop: false, hostHead: null })).toBe(false);
  });
});
