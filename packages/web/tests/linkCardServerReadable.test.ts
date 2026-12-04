import { describe, expect, it } from "vitest";
import { serverReadsMessageLinks } from "../src/components/message/linkCardRead";

// #triage:#555: the link read answered 404 `message_not_found` ~4,900 times a
// week, every one for a message the server never reads links of: a message
// still being sent (a local id) or a system / action message. The page asks
// only for the messages the server's own gate admits.
const id = "0f8a2c4e-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
const card = { kind: "message-card", revision: 1, card: {} };

describe("serverReadsMessageLinks", () => {
  it("reads an ordinary chat message the server issued", () => {
    expect(serverReadsMessageLinks({ id, messageType: "chat", actionMetadata: null })).toBe("any");
    expect(serverReadsMessageLinks({ id })).toBe("any");
  });

  it("does not read a message still being sent", () => {
    expect(serverReadsMessageLinks({ id: `optimistic-${id}`, messageType: "chat" })).toBe(null);
    expect(serverReadsMessageLinks({ id: "optimistic-1732096000000", messageType: "chat" })).toBe(null);
  });

  it("does not read a system message or one with action metadata other than a card", () => {
    expect(serverReadsMessageLinks({ id, messageType: "system" })).toBe(null);
    expect(serverReadsMessageLinks({ id, messageType: "chat", actionMetadata: { kind: "action-card" } })).toBe(null);
  });

  it("reads a card message with the batched read only: the GET refuses it", () => {
    expect(serverReadsMessageLinks({ id, messageType: "chat", actionMetadata: card })).toBe("batched");
  });
});
