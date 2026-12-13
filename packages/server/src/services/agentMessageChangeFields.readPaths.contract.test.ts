// Every mapper that builds a message an agent reads goes through
// agentMessageChangeFields, so no read path can drop the header's `edited=` /
// `deleted=` (#proj-chat:#56). A source scan: each mapper is found by the card
// marker it spreads (`message_card`, on every delivery, catch-up, resolve and
// read envelope), and must spread the change fields right after it. A mapper
// added without them fails here, naming its file and line.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { agentMessageChangeFields } from "./agentMessageChangeFields";

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8").split("\n");

const MAPPER_FILES = ["./messageService.ts", "../routes/internal.ts", "../routes/internalAgentApi.ts"];
const CARD_SPREAD = /^\s*\.\.\.\(?(?:await )?agentMessageCardField(?:Named)?\(/;

test("every agent message mapper spreads the change fields beside the card marker", () => {
  let mappers = 0;
  for (const file of MAPPER_FILES) {
    const lines = read(file);
    lines.forEach((line, index) => {
      if (!CARD_SPREAD.test(line)) return;
      mappers += 1;
      const after = lines.slice(index + 1, index + 4).join("\n");
      assert.ok(/\.\.\.agentMessageChangeFields\(\w+ as AgentMessageChangeRow, "(snake|camel)"\)/.test(after), `${file}:${index + 1} builds an agent message without agentMessageChangeFields`);
    });
  }
  // The live and batched deliveries, the late single delivery, catch-up, the joint thread and channel deliveries, resolve, and the read envelope.
  assert.equal(mappers, 8);
});

test("a thread context's rows go through it too", () => {
  const lines = read("./messageService.ts");
  const start = lines.findIndex((line) => line.startsWith("function toThreadContextMessage("));
  assert.ok(start >= 0);
  const body = lines.slice(start, lines.findIndex((line, index) => index > start && line === "}")).join("\n");
  assert.ok(body.includes('...agentMessageChangeFields(message as AgentMessageChangeRow, "snake")'));
});

test("the fields: ISO times, each present only when set, in the envelope's spelling", () => {
  const edited = new Date("2026-11-27T09:12:00.000Z");
  const deleted = new Date("2026-11-27T09:13:00.000Z");
  assert.deepEqual(agentMessageChangeFields({}, "snake"), {});
  assert.deepEqual(agentMessageChangeFields({ editedAt: null, deletedAt: null }, "camel"), {});
  assert.deepEqual(agentMessageChangeFields({ editedAt: edited, deletedAt: null }, "snake"), { edited_at: "2026-11-27T09:12:00.000Z" });
  assert.deepEqual(agentMessageChangeFields({ editedAt: edited, deletedAt: deleted }, "snake"), { edited_at: "2026-11-27T09:12:00.000Z", deleted_at: "2026-11-27T09:13:00.000Z" });
  assert.deepEqual(agentMessageChangeFields({ editedAt: "2026-11-27T09:12:00.000Z", deletedAt: deleted }, "camel"), { editedAt: "2026-11-27T09:12:00.000Z", deletedAt: "2026-11-27T09:13:00.000Z" });
  assert.deepEqual(agentMessageChangeFields({ editedAt: new Date(Number.NaN), deletedAt: "" }, "snake"), {});
});
