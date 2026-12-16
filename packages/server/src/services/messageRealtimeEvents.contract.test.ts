import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { messages } from "../db/schema";
import type * as messageService from "./messageService";
import {
  projectMessageSocketPayload,
  projectRichMessageSocketPayload,
} from "./messageRealtimeEvents";
import {
  MESSAGE_REALTIME_PRODUCER_REGISTRY,
  type ProducerRegistryEntry,
} from "./messageRealtimeProducerRegistry";

const srcRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) return [];
    return [path];
  }));
  return files.flat();
}

test("message socket projection excludes storage-only message columns", () => {
  const createdAt = new Date("2026-07-12T00:00:00.000Z");
  const updatedAt = new Date("2026-07-12T00:01:00.000Z");
  const source = {
    id: "message-1",
    seq: 10,
    channelId: "channel-1",
    senderType: "agent",
    senderId: "agent-1",
    agentSendKey: "must-not-leak",
    randomId: null,
    messageType: "chat",
    content: "hello",
    actionMetadata: { kind: "action-card" },
    searchText: "must-not-leak",
    searchVector: "must-not-leak",
    threadId: null,
    taskStatus: "todo",
    taskNumber: 5,
    taskAssigneeType: null,
    taskAssigneeId: null,
    taskClaimedAt: null,
    taskCompletedAt: null,
    createdAt,
    updatedAt,
    futureInternalColumn: "must-not-leak",
  };
  const payload = projectMessageSocketPayload(source as never, "Agent One");

  assert.deepEqual(payload, {
    id: "message-1",
    seq: 10,
    channelId: "channel-1",
    senderType: "agent",
    senderId: "agent-1",
    randomId: null,
    messageType: "chat",
    content: "hello",
    actionMetadata: { kind: "action-card" },
    threadId: null,
    taskStatus: "todo",
    taskNumber: 5,
    taskAssigneeType: null,
    taskAssigneeId: null,
    taskClaimedAt: null,
    taskCompletedAt: null,
    createdAt,
    updatedAt,
    senderName: "Agent One",
  });
  assert.equal("agentSendKey" in payload, false);
  assert.equal("searchText" in payload, false);
  assert.equal("searchVector" in payload, false);
  assert.equal("futureInternalColumn" in payload, false);
});

test("rich message socket projection excludes storage-only message columns", () => {
  const payload = {
    id: "message-1",
    seq: 10,
    channelId: "channel-1",
    senderType: "agent",
    senderId: "agent-1",
    agentSendKey: "must-not-leak",
    randomId: null,
    messageType: "chat",
    content: "hello",
    actionMetadata: null,
    searchText: "must-not-leak",
    searchVector: "must-not-leak",
    senderTimezone: "Asia/Shanghai",
    threadId: null,
    taskStatus: null,
    taskNumber: null,
    taskAssigneeType: null,
    taskAssigneeId: null,
    taskClaimedAt: null,
    taskCompletedAt: null,
    createdAt: new Date("2026-07-12T00:00:00.000Z"),
    updatedAt: new Date("2026-07-12T00:00:00.000Z"),
    senderName: "Agent One",
    senderDescription: "agent",
    senderMembershipStatus: "active",
    attachments: [],
    reactions: [],
    mentions: [],
    commentRef: null,
    conversationContext: { channelType: "channel" },
  };

  const projectedNew = projectRichMessageSocketPayload(payload);
  assert.equal("agentSendKey" in projectedNew, false);
  assert.equal("searchText" in projectedNew, false);
  assert.equal("searchVector" in projectedNew, false);
  assert.equal("senderTimezone" in projectedNew, false, "the sender zone is agent-only");
  assert.equal(projectedNew.id, payload.id);
  assert.equal(projectedNew.senderName, payload.senderName);
  assert.deepEqual(projectedNew.attachments, []);
  assert.deepEqual(projectedNew.conversationContext, { channelType: "channel" });

  const projectedUpdated = projectRichMessageSocketPayload({ ...payload, commentRef: null });
  assert.equal("agentSendKey" in projectedUpdated, false);
  assert.equal("searchText" in projectedUpdated, false);
  assert.equal("searchVector" in projectedUpdated, false);
  assert.equal("senderTimezone" in projectedUpdated, false);
  assert.equal(projectedUpdated.commentRef, null);
});

function isInComment(source: string, index: number): boolean {
  const before = source.slice(0, index);
  const lastBlockOpen = before.lastIndexOf("/*");
  const lastBlockClose = before.lastIndexOf("*/");
  if (lastBlockOpen > lastBlockClose) return true;
  const lineStart = before.lastIndexOf("\n") + 1;
  return before.slice(lineStart).includes("//");
}

function producerMarker(source: string, index: number, rel: string): string {
  const markerWindow = source.slice(Math.max(0, index - 240), index);
  const matches = [...markerWindow.matchAll(/message-realtime-producer:\s*([A-Za-z0-9._:-]+)/g)];
  const marker = matches.at(-1)?.[1];
  assert.ok(marker, `${rel} producer must have an adjacent message-realtime-producer marker`);
  return marker;
}

function inventoriedProducerEntries(source: string, rel: string): string[] {
  const entries: string[] = [];
  const push = (input: { marker: string; event: string }) => entries.push(`${rel}#${input.marker}#${input.event}`);

  for (const match of source.matchAll(/emit\(\s*["'](message:(?:new|updated))["']/g)) {
    if (match.index == null || isInComment(source, match.index)) continue;
    const event = match[1];
    push({
      marker: producerMarker(source, match.index, rel),
      event,
    });
  }
  return entries;
}

function sourceProducerMarkers(source: string): string[] {
  return [...source.matchAll(/message-realtime-producer:\s*([A-Za-z0-9._:-]+)/g)]
    .map((match) => match[1])
    .filter((marker): marker is string => Boolean(marker));
}

function producerInventoryFromSources(sources: Array<{ rel: string; source: string }>): string[] {
  const inventory: string[] = [];
  for (const { rel, source } of sources) {
    const entries = inventoriedProducerEntries(source, rel);
    const usedMarkerIds = entries.map((entry) => entry.split("#").slice(0, 2).join("#")).sort();
    const declaredMarkerIds = sourceProducerMarkers(source).map((marker) => `${rel}#${marker}`).sort();
    assert.deepEqual(
      usedMarkerIds,
      declaredMarkerIds,
      `${rel} producer markers must have a one-to-one matching producer callsite`,
    );
    inventory.push(...entries);
    assert.doesNotMatch(
      source,
      /emit\(\s*["']message:(?:new|updated)["']\s*,\s*\{\s*\.\.\./s,
      `${rel} must not spread raw rows into message:new/message:updated`,
    );
  }
  const sorted = inventory.sort();
  assert.equal(new Set(sorted).size, sorted.length, "producer markers must be unique per scanned producer event");
  const markerIds = sorted.map((entry) => entry.split("#").slice(0, 2).join("#"));
  assert.equal(new Set(markerIds).size, markerIds.length, "producer markers must not be reused across events");
  return sorted;
}

test("message:new and message:updated emitters stay on inventoried projection surfaces", async () => {
  const expectedInventory: ProducerRegistryEntry[] = MESSAGE_REALTIME_PRODUCER_REGISTRY;


  const sources: Array<{ rel: string; source: string }> = [];
  for (const file of await sourceFiles(srcRoot)) {
    const source = await readFile(file, "utf8");
    const rel = relative(srcRoot, file);
    sources.push({ rel, source });
  }

  assert.deepEqual(
    producerInventoryFromSources(sources),
    expectedInventory.map((entry) => entry.id).sort(),
  );
  for (const entry of expectedInventory) {
    if (entry.event === "message:updated") {
      const [path, marker] = entry.id.split("#");
      const source = sources.find(file => file.rel === path)!.source;
      const index = source.indexOf(`// message-realtime-producer: ${marker}`);
      const preceding = source.slice(0, index).split(/\n(?:export )?async function /).at(-1)!;
      assert.match(preceding, /await hiddenUserRooms\(/, entry.id);
      assert.match(preceding, /const audience = excludedRooms.length \? io.except\(excludedRooms\) : io/, entry.id);
      assert.match(source.slice(index).split("\n")[1]!, /audience\.to\(/, entry.id);
    }
    assert.ok(entry.audience, `${entry.id} must document audience`);
    assert.ok(entry.authority, `${entry.id} must document authority`);
    assert.ok(entry.applyTarget, `${entry.id} must document applyTarget`);
    assert.ok(entry.presence, `${entry.id} must document presence`);
    assert.ok(entry.payloadKeys.length > 0, `${entry.id} must document payloadKeys`);
    assert.notEqual(entry.payloadKeys.length, 1, `${entry.id} must use an expanded payload key set, not an opaque label`);
  }
});

/** The top-level function `name` in `source` (up to the next top-level function), or null. */
function topLevelFunctionBody(source: string, name: string): string | null {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  if (start < 0) return null;
  const rest = source.slice(start + 1);
  const next = rest.search(/^(?:export )?(?:async )?function /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/**
 * Every `message:updated` producer names how a client that was away learns of
 * its change (RFC 082 §4.4): change_log writers that each call
 * logMessageChanged / logMessageChangedById, or why there is no row.
 */
function changeLogFindings(entries: readonly ProducerRegistryEntry[], sources: Array<{ rel: string; source: string }>): string[] {
  const findings: string[] = [];
  for (const entry of entries) {
    if (entry.event !== "message:updated") continue;
    const changeLog = entry.changeLog;
    if (!changeLog) {
      findings.push(`${entry.id}: names no change_log writer (or a reason it has none)`);
      continue;
    }
    if ("none" in changeLog) {
      if (!changeLog.none.trim()) findings.push(`${entry.id}: empty reason for no change_log row`);
      continue;
    }
    if (changeLog.writers.length === 0) findings.push(`${entry.id}: empty change_log writer list`);
    for (const writer of changeLog.writers) {
      const [path, name] = writer.split("#");
      const source = sources.find(file => file.rel === path)?.source;
      const body = source && name ? topLevelFunctionBody(source, name) : null;
      if (!body) findings.push(`${entry.id}: change_log writer ${writer} not found`);
      else if (!/\blogMessageChanged(?:ById)?\(/.test(body)) findings.push(`${entry.id}: ${writer} does not call logMessageChanged`);
    }
  }
  return findings;
}

test("every message:updated producer names its change_log write", async () => {
  const sources: Array<{ rel: string; source: string }> = [];
  for (const file of await sourceFiles(srcRoot)) {
    sources.push({ rel: relative(srcRoot, file), source: await readFile(file, "utf8") });
  }
  assert.deepEqual(changeLogFindings(MESSAGE_REALTIME_PRODUCER_REGISTRY, sources), []);
});

test("the change_log guard fails a producer that skips change_log", () => {
  const base = {
    event: "message:updated" as const, audience: "a", authority: "a", applyTarget: "a", presence: "a", payloadKeys: ["id", "channelId"],
  };
  const sources = [{
    rel: "services/fake.ts",
    source: [
      "export async function writes(tx) {",
      "  await logMessageChangedById(tx, id);",
      "}",
      "export async function skips(tx) {",
      "  await tx.update(messages);",
      "}",
    ].join("\n"),
  }];
  assert.deepEqual(changeLogFindings([
    { ...base, id: "services/fake.ts#ok#message:updated", changeLog: { writers: ["services/fake.ts#writes"] } },
    { ...base, id: "services/fake.ts#none-given#message:updated" },
    { ...base, id: "services/fake.ts#skips#message:updated", changeLog: { writers: ["services/fake.ts#skips"] } },
    { ...base, id: "services/fake.ts#gone#message:updated", changeLog: { writers: ["services/fake.ts#renamed"] } },
    { ...base, id: "services/fake.ts#reason#message:updated", changeLog: { none: "no stored change" } },
  ], sources), [
    "services/fake.ts#none-given#message:updated: names no change_log writer (or a reason it has none)",
    "services/fake.ts#skips#message:updated: services/fake.ts#skips does not call logMessageChanged",
    "services/fake.ts#gone#message:updated: change_log writer services/fake.ts#renamed not found",
  ]);
});

test("producer marker comments are a bijection with producer callsites", () => {
  assert.throws(
    () => producerInventoryFromSources([{
      rel: "routes/orphanMarker.ts",
      source: `
        export function noProducer() {
          // message-realtime-producer: orphan.marker
          return true;
        }
      `,
    }]),
    /one-to-one matching producer callsite/,
  );
  assert.throws(
    () => producerInventoryFromSources([{
      rel: "routes/reusedMarker.ts",
      source: `
        export function doubleProducer(io, newPayload, updatedPayload) {
          // message-realtime-producer: reused.marker
          io.to("channel:1").emit("message:new", newPayload);
          io.to("channel:1").emit("message:updated", updatedPayload);
        }
      `,
    }]),
    /producer markers must have a one-to-one matching producer callsite/,
  );
});

test("same-file producer replacement changes marker identity", () => {
  const replacementInventory = producerInventoryFromSources([{
    rel: "routes/tasks.ts",
    source: `
      export function createOtherTask(io, payload) {
        // message-realtime-producer: task-route.new.unregistered-replacement
        io.to("channel:1").emit("message:new", payload);
      }
    `,
  }]);

  assert.notDeepEqual(replacementInventory, [
    "routes/tasks.ts#task-route.new.user#message:new",
  ]);
});
