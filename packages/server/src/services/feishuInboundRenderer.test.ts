import { describe, expect, test } from "vitest";

import type { DatabaseExecutor } from "../db/index";
import type { ExternalInboundRenderContext } from "./externalInboundProviderRenderers";
import { FEISHU_MAX_INBOUND_CONTENT_BYTES } from "./feishuBridgeInboundRender";
import { FEISHU_INBOUND_RENDERER, type FeishuNormalizedBody } from "./feishuInboundRenderer";

const BOT = "ou_bot0001";

function body(text: string, mentions: FeishuNormalizedBody["mentions"] = [], messageType = "text"): string {
  return JSON.stringify({ messageType, content: JSON.stringify({ text }), mentions });
}

/** The render context of an install whose bot open_id is `installBot` (no install row when null). */
function context(installBot: string | null, labels?: ReadonlyMap<string, string>): ExternalInboundRenderContext {
  const executor = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (installBot === null ? [] : [{ botUserId: installBot }]) }) }) }),
  } as unknown as DatabaseExecutor;
  return {
    executor,
    event: { provider: "feishu", appRegistrationId: "reg", installId: "install", workspaceId: "tenant" },
    memberProfiles: [],
    principalLabels: new Map(),
    imMemberLabels: labels ? async (_provider, names) => new Map(names.flatMap((name) => {
      const label = labels.get(name);
      return label === undefined ? [] : [[name, label] as const];
    })) : null,
  };
}

/** Renders `content` as the worker does, then asks the wake rule with that same render (peng #17974). */
async function renderAndWake(content: string, botUserId: string | null, labels?: ReadonlyMap<string, string>) {
  const rendered = await FEISHU_INBOUND_RENDERER.render(content, context(botUserId, labels));
  return { rendered, wakes: FEISHU_INBOUND_RENDERER.nativeBotMentionWakesAgents(content, botUserId, rendered) };
}

describe("Feishu renderer: an @ of the app's bot wakes the bound channel's agents (#81, Slack parity)", () => {
  const wakes = async (content: string, botUserId: string | null) => (await renderAndWake(content, botUserId)).wakes;

  test("a mention whose open_id is the install's bot open_id wakes, wherever it is among the mentions", async () => {
    expect(await wakes(body("@_user_1 look", [{ key: "@_user_1", openId: BOT, name: "Raft" }]), BOT)).toBe(true);
    expect(await wakes(body("@_user_1 and @_user_2", [
      { key: "@_user_1", openId: "ou_alice0001", name: "Alice" },
      { key: "@_user_2", openId: BOT, name: "Raft" },
    ]), BOT)).toBe(true);
    const post = JSON.stringify({
      messageType: "post",
      content: JSON.stringify({ title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Raft" }]] }),
      mentions: [{ key: "@_user_1", openId: BOT, name: "Raft" }],
    });
    expect(await wakes(post, BOT)).toBe(true);
  });

  test("a picked member, another bot, @所有人 or a typed @name of the bot wakes nobody", async () => {
    expect(await wakes(body("@_user_1", [{ key: "@_user_1", openId: "ou_alice0001", name: "Alice" }]), BOT)).toBe(false);
    expect(await wakes(body("@_user_1", [{ key: "@_user_1", openId: "ou_otherbot01", name: "Raft" }]), BOT)).toBe(false);
    expect(await wakes(body("@_all hi", [{ key: "@_all", openId: "all", name: "所有人" }]), BOT)).toBe(false);
    expect(await wakes(body("@_all hi", [{ key: "@_all", openId: null, name: "所有人" }]), BOT)).toBe(false);
    expect(await wakes(body("@Raft please look"), BOT)).toBe(false);
  });

  test("no bot open_id on the install, or a body that is not a normalized Feishu body, wakes nobody", async () => {
    const picked = body("@_user_1", [{ key: "@_user_1", openId: BOT, name: "Raft" }]);
    expect(await wakes(picked, null)).toBe(false);
    expect(await wakes(picked, "")).toBe(false);
    expect(await wakes(body("@_user_1", [{ key: "@_user_1", openId: null, name: "Raft" }]), "")).toBe(false);
    expect(await wakes(`hi <@${BOT}>`, BOT)).toBe(false);
    expect(await wakes(JSON.stringify({ messageType: "text", content: "{}", mentions: [{ key: "@_user_1", openId: BOT, name: "x" }], extra: 1 }), BOT)).toBe(false);
  });
  test("peng #17974: only an @ in the body Raft stores counts: a post's other translation, or a mentions[] entry no placeholder uses, wakes nobody", async () => {
    const post = (content: Record<string, unknown>) => JSON.stringify({
      messageType: "post", content: JSON.stringify(content), mentions: [{ key: "@_user_1", openId: BOT, name: "Raft" }],
    });
    const at = { tag: "at", user_id: "@_user_1", user_name: "Raft" };
    // The first locale is the stored one (feishuBridgeInboundRender).
    expect(await wakes(post({ zh_cn: { title: "", content: [[{ tag: "text", text: "早上好" }]] }, en_us: { title: "", content: [[at]] } }), BOT)).toBe(false);
    expect(await wakes(post({ zh_cn: { title: "", content: [[at, { tag: "text", text: " 早上好" }]] }, en_us: { title: "", content: [[{ tag: "text", text: "hi" }]] } }), BOT)).toBe(true);
    expect(await wakes(body("no placeholder here", [{ key: "@_user_1", openId: BOT, name: "Raft" }]), BOT)).toBe(false);
  });

  test("peng #17974: an @ of the bot cut off by the inbound byte cap is not in the stored message and wakes nobody; one before the cut does", async () => {
    const filler = "字".repeat(Math.ceil(FEISHU_MAX_INBOUND_CONTENT_BYTES / 3));
    expect(await wakes(body(`${filler} @_user_1`, [{ key: "@_user_1", openId: BOT, name: "Raft" }]), BOT)).toBe(false);
    expect(await wakes(body(`@_user_1 ${filler}`, [{ key: "@_user_1", openId: BOT, name: "Raft" }]), BOT)).toBe(true);
  });

  test("peng #17974: with member labels the wake follows the stored body at the byte cap: a label shorter than +feishu keeps the @ and wakes; a longer one cuts it and wakes nobody", async () => {
    const cap = FEISHU_MAX_INBOUND_CONTENT_BYTES - 256 - Buffer.byteLength("…");
    const mentions = [
      { key: "@_user_1", openId: "ou_member01", name: "Member" },
      { key: "@_user_2", openId: BOT, name: "Raft" },
    ];
    // `@_user_1 ` + filler + `@Raft` fills the budget exactly when the member's label is `size` bytes.
    const at = (size: number) => body(`@_user_1 ${"x".repeat(cap - size - 1 - "@Raft".length)}@_user_2 ${"y".repeat(64)}`, mentions);
    const plain = Buffer.byteLength("+feishu:\"Member\"");
    // A short label (`@M`): the stored body keeps the bot's @, though a +feishu render would have cut it.
    const short = await renderAndWake(at(2), BOT, new Map([["Member", "@M"]]));
    expect(short.rendered.content.endsWith("@Raft…")).toBe(true);
    expect(short.wakes).toBe(true);
    expect((await renderAndWake(at(2), BOT)).wakes).toBe(false);
    // A long label: the stored body lost the bot's @, though a +feishu render would have kept it.
    const long = await renderAndWake(at(plain), BOT, new Map([["Member", "@Member（飞书）"]]));
    expect(long.rendered.content.includes("@Raft")).toBe(false);
    expect(long.wakes).toBe(false);
    const unlabeled = await renderAndWake(at(plain), BOT);
    expect(unlabeled.rendered.content.endsWith("@Raft…")).toBe(true);
    expect(unlabeled.wakes).toBe(true);
  });
});
