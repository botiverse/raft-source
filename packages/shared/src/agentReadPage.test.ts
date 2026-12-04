import { describe, expect, it } from "vitest";

import { AGENT_READ_PAGE_MAX_BYTES } from "./agentApiContract";
import { formatAgentInboxReadText } from "./agentInboxReadText";
import { indentAgentBodyContinuationLines } from "./agentMessageText";
import { agentReadTextSize, cutAgentReadBody, fitAgentReadPage, formatAgentReadPageCutReason, isAgentThreadTargetRef, pageAgentReadBody, type AgentReadRowSize } from "./agentReadPage";

const row = (bytes: number, lines = 1): AgentReadRowSize => ({ bytes, lines });
const budget = { maxBytes: 100, maxLines: 10 };

describe("fitAgentReadPage", () => {
  it("keeps every row when they fit", () => {
    expect(fitAgentReadPage([row(30), row(30), row(30)], { kind: "newest" }, budget)).toEqual({ start: 0, end: 3, cut: null, overBudgetIndex: null });
  });

  it("a latest or --before page keeps its newest rows and cuts the older side", () => {
    expect(fitAgentReadPage([row(40), row(40), row(40), row(40)], { kind: "newest" }, budget)).toEqual({ start: 2, end: 4, cut: "older", overBudgetIndex: null });
  });

  it("an --after / --unread page keeps its oldest rows and cuts the newer side", () => {
    expect(fitAgentReadPage([row(40), row(40), row(40), row(40)], { kind: "oldest" }, budget)).toEqual({ start: 0, end: 2, cut: "newer", overBudgetIndex: null });
  });

  it("an --around page keeps the anchor and trims both sides around it", () => {
    expect(fitAgentReadPage([row(30), row(30), row(30), row(30), row(30)], { kind: "around", anchorIndex: 2 }, budget))
      .toEqual({ start: 1, end: 4, cut: "both", overBudgetIndex: null });
  });

  it("the line limit cuts too", () => {
    expect(fitAgentReadPage([row(5, 6), row(5, 6)], { kind: "oldest" }, budget)).toEqual({ start: 0, end: 1, cut: "newer", overBudgetIndex: null });
  });

  it("always keeps one printed row, and names it when it is over the budget alone", () => {
    expect(fitAgentReadPage([row(10), row(500)], { kind: "newest" }, budget)).toEqual({ start: 1, end: 2, cut: "older", overBudgetIndex: 1 });
  });

  it("rows not printed (size zero) ride along free", () => {
    expect(fitAgentReadPage([{ bytes: 0, lines: 0 }, row(60), { bytes: 0, lines: 0 }, row(60)], { kind: "oldest" }, budget))
      .toEqual({ start: 0, end: 3, cut: "newer", overBudgetIndex: null });
  });
});

describe("agentReadTextSize", () => {
  it("counts UTF-8 bytes (with the line break) and lines", () => {
    expect(agentReadTextSize("ab\n中")).toEqual({ bytes: 2 + 1 + 3 + 1, lines: 2 });
  });
});

describe("cutAgentReadBody", () => {
  it("cuts to the room, never inside a character, and names the read that goes on where the cut stopped", () => {
    const content = "中".repeat(10_000);
    const cut = cutAgentReadBody(content, { messageId: "11111111-2222-4333-8444-555555555555", room: 3_000, roomLines: 600 });
    expect(agentReadTextSize(cut.text).bytes).toBeLessThanOrEqual(3_000);
    const [body, note, ...rest] = cut.text.split("\n");
    expect(rest).toEqual([]);
    expect(body).toMatch(/^中+$/);
    expect(cut.nextByte).toBe(body!.length * 3);
    expect(note).toBe(`[Message cut at 16 KB: ${cut.nextByte.toLocaleString("en-US")} of 30,000 bytes shown. Read the rest to mark it read: raft message resolve 11111111-2222-4333-8444-555555555555 --from ${cut.nextByte}]`);
    // The rest reads from exactly there: cut part + rest is the whole body.
    const restPage = pageAgentReadBody(content, { fromByte: cut.nextByte, roomBytes: 100_000, roomLines: 600 })!;
    expect(body! + restPage.text).toBe(content);
  });

  it("a cut at a line end goes on at the next line", () => {
    const content = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const cut = cutAgentReadBody(content, { messageId: "m", room: 4_000, roomLines: 600 });
    const restPage = pageAgentReadBody(content, { fromByte: cut.nextByte, roomBytes: 100_000, roomLines: 10_000 })!;
    const shown = cut.text.split("\n").slice(0, -1).join("\n");
    expect(`${shown}\n${restPage.text}`).toBe(content);
  });

  it("measures the body as printed: every line's continuation prefix counts", () => {
    const content = Array.from({ length: 5_000 }, () => "ab").join("\n");
    const cut = cutAgentReadBody(content, { messageId: "m", room: 16_000, roomLines: 600 }).text;
    expect(agentReadTextSize(indentAgentBodyContinuationLines(cut)).bytes).toBeLessThanOrEqual(16_000);
    const longLines = Array.from({ length: 400 }, () => "x".repeat(30)).join("\n");
    const cutLong = cutAgentReadBody(longLines, { messageId: "m", room: 10_000, roomLines: 600 }).text;
    expect(agentReadTextSize(indentAgentBodyContinuationLines(cutLong)).bytes).toBeLessThanOrEqual(10_000);
  });

  it("cuts to the line room", () => {
    const content = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const cut = cutAgentReadBody(content, { messageId: "m", room: 100_000, roomLines: 600 }).text;
    expect(agentReadTextSize(cut).lines).toBeLessThanOrEqual(600);
  });
});

it("formatAgentReadPageCutReason names the budget", () => {
  expect(formatAgentReadPageCutReason()).toBe("Page cut at 16 KB.");
  expect(formatAgentReadPageCutReason(8_000)).toBe("Page cut at 8 KB.");
  expect(AGENT_READ_PAGE_MAX_BYTES).toBe(16_000);
});

describe("pageAgentReadBody", () => {
  it("pages a body by UTF-8 byte offsets that join back into the whole, each page within its room as printed", () => {
    const content = Array.from({ length: 3_000 }, (_, index) => `第${index}行 line`).join("\n");
    const pages: string[] = [];
    let from = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const page = pageAgentReadBody(content, { fromByte: from, roomBytes: 4_000, roomLines: 600 })!;
      expect(agentReadTextSize(indentAgentBodyContinuationLines(page.text)).bytes).toBeLessThanOrEqual(4_001);
      pages.push(page.text);
      if (page.nextByte === null) break;
      from = page.nextByte;
    }
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.join("\n")).toBe(content);
  });

  it("a body that fits is one page with no next; an offset inside a character or past the end is refused", () => {
    expect(pageAgentReadBody("short", { fromByte: 0, roomBytes: 100, roomLines: 10 })).toEqual({ text: "short", nextByte: null, totalBytes: 5 });
    expect(pageAgentReadBody("中文", { fromByte: 1, roomBytes: 100, roomLines: 10 })).toBeNull();
    expect(pageAgentReadBody("中文", { fromByte: 3, roomBytes: 100, roomLines: 10 })?.text).toBe("文");
    expect(pageAgentReadBody("中文", { fromByte: 6, roomBytes: 100, roomLines: 10 })).toBeNull();
  });
});

describe("a page whose one row is a cut body names the read that marks it read, not the same read again", () => {
  const cutRow = { seq: 9, message_id: "aaaabbbb-1111-4222-8333-444455556666", channel_type: "channel", channel_name: "general", sender_type: "human", sender_name: "alice", timestamp: "2026-09-25T11:40:00.000Z", content: "x\n[Message cut at 16 KB: 1 of 40,000 bytes shown. Read the rest to mark it read: raft message resolve aaaabbbb-1111-4222-8333-444455556666 --from 2]", body_cut: true as const, body_next: 2 };
  it("inbox read", () => {
    const text = formatAgentInboxReadText({
      response: { target: "#general", kind: "conversation", entries: [], unreadBefore: 2, remaining: 2, remainingCapped: false, consumed: false, nextCursor: null },
      entries: [cutRow],
    });
    expect(text.split("\n").at(-1)).toBe("Next: read the rest to mark it read: raft message resolve aaaabbbb-1111-4222-8333-444455556666 --from 2");
  });
});

describe("isAgentThreadTargetRef", () => {
  const fullId = "fceca319-cd62-4509-b8d1-27f1b96c52d1";
  it("a thread target ends in the root's short id or its full id", () => {
    expect(isAgentThreadTargetRef("#wa-main:fceca319")).toBe(true);
    expect(isAgentThreadTargetRef(`#wa-main:${fullId}`)).toBe(true);
    expect(isAgentThreadTargetRef(`#wa-main:${fullId.toUpperCase()}`)).toBe(true);
    expect(isAgentThreadTargetRef(`dm:@alice:${fullId}`)).toBe(true);
    expect(isAgentThreadTargetRef(`dm:@alice~human:${fullId}`)).toBe(true);
  });
  it("a channel, a DM, or a suffix of another shape is not", () => {
    expect(isAgentThreadTargetRef("#wa-main")).toBe(false);
    expect(isAgentThreadTargetRef("dm:@alice")).toBe(false);
    expect(isAgentThreadTargetRef("#wa-main:fceca31")).toBe(false);
    expect(isAgentThreadTargetRef("#wa-main:fceca319-cd62")).toBe(false);
    expect(isAgentThreadTargetRef(`#wa-main:${fullId}x`)).toBe(false);
  });
});
