/**
 * Web's loader for the Activity Done contract cases the app runs too
 * (packages/shared/contract-cases/activity-done/, format in its README).
 * Every case file is validated against the schema, and every agreed case runs
 * through web's own code, the store included (these rules are not shared
 * functions yet):
 *
 * - done_request: the store's markDone on a listed row (the current server),
 *   and markDoneOnServer (a row of another server, after a switch). Each must
 *   send exactly the case's Done write, or none.
 * - remote_done: syncConversationApply applySyncConversation with the case's change,
 *   over the case's rows in the store (inboxStore applyRemoteDone). False:
 *   cannotTell (the lists are read). True: removed (no row left, and the Done
 *   hold armed for each) or keptNewerActivity (the rows as they were).
 * - done_frontier_hold: the store's markDone, its write, list answers
 *   (refreshInbox) and live messages (receiveChannelMessage /
 *   receiveThreadReply), with Date.now moved to each step's atMs. `hold` reads
 *   which hold is armed: the marker hold (hasInboxLocalRowHold) or the
 *   frontier hold (inboxDoneFrontierHoldKeepsOut on the given row).
 *
 * A case with a web knownGaps entry is a skipped test naming why. A case not
 * agreed yet is skipped for the rule and run against web's candidate
 * (`currentBehaviourOf: ["web"]`), so a change on web's side fails here.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type { InboxItem } from "../src/store/inboxStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, getInboxItemKey, hasInboxLocalRowHold } = await import("../src/store/inboxStore");
const { clearInboxDoneFrontierHolds, inboxDoneFrontierHoldKeepsOut } = await import("../src/store/inboxDoneFrontierHold");
const { markDoneOnServer } = await import("../src/store/inboxActivityWrites");
const { applySyncConversation } = await import("../src/store/syncConversationApply");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { default: api } = await import("../src/api/client");

const SERVER = "server-1";
const CONVERSATION = "conversation-1";
const KNOWN_FORMAT_VERSIONS = new Set([1]);

type RowKind = "channel" | "dm" | "thread";
type HoldRow = { marker: string | null; doneFrontierSeq?: string; latestMessageId: string };
type HoldStep =
  | { act: "markDone" | "writeCommits" | "writeFails"; atMs: number }
  | { act: "answer"; atMs: number; row: HoldRow }
  | { act: "liveMessage"; atMs: number; quiet: boolean };
type SyncStep = { act: "syncConversation"; done?: { done: boolean; doneFrontierSeq: string | null }; follow?: { followed: boolean; threadDone: boolean } };
type Request = { method: "POST"; path: string; body: Record<string, string> } | null;
type HoldKind = "marker" | "frontier" | "none";
type Checkpoint = { afterStep: number; shown?: boolean; hold?: HoldKind };
type Expectation = { request?: Request; outcome?: "removed" | "keptNewerActivity" | "cannotTell"; shown?: boolean; hold?: HoldKind };
type ContractCase = {
  formatVersion: number;
  id: string;
  rule: "done_request" | "remote_done" | "done_frontier_hold";
  status: "agreed" | "pending-product-decision";
  knownGaps?: { client: string; reason: string }[];
  given: {
    row?: { kind: RowKind; id?: string; doneFrontierSeq?: string | null } & Partial<HoldRow>;
    rows?: { kind: RowKind; latestActivitySeq?: string }[];
  };
  steps: (HoldStep | SyncStep)[];
  checkpoints?: Checkpoint[];
  expect?: Expectation;
  decision?: { question: string; candidates: { id: string; currentBehaviourOf: string[]; checkpoints?: Checkpoint[]; expect: Expectation }[] };
};

const sharedRoot = dirname(createRequire(import.meta.url).resolve("@botiverse/raft-shared/package.json"));
const casesDir = join(sharedRoot, "contract-cases", "activity-done");
const schema = JSON.parse(readFileSync(join(casesDir, "case.schema.json"), "utf8")) as object;
const cases = readdirSync(join(casesDir, "cases"))
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ name, value: JSON.parse(readFileSync(join(casesDir, "cases", name), "utf8")) as ContractCase }));

// ---- The store ------------------------------------------------------------------

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);
let posts: { path: string; body: unknown }[] = [];

function resetInbox(items: InboxItem[] = []) {
  triggerServerReset();
  clearInboxDoneFrontierHolds();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items, groups: [], filter: "all", channelFilterId: null, loading: false, loadingMore: false, hasMore: false, loaded: true,
    totalCount: items.length, totalUnreadCount: 0, activeUnreadCount: 0, scrollTop: 0, focusedItemKey: null,
  });
}

async function flushPromises() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** The list endpoint serves these rows, each with its read-state marker as the server carries it. */
function serveItems(items: InboxItem[]) {
  api.get = (async () => ({
    data: {
      items: items.map((item) => {
        const marker = (item as { readStateLatestActivitySeq?: string | null }).readStateLatestActivitySeq ?? null;
        return { ...item, readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: marker ? { messageId: "m", seq: marker } : null } };
      }),
      totalCount: items.length,
      totalUnreadCount: 0,
      hasMore: false,
    },
  })) as typeof api.get;
}

const visibleKeys = () => useInboxStore.getState().items.map((item) => getInboxItemKey(item));

/** A store row of the case's kind for the conversation. `doneFrontierSeq` absent: an older server's row (the key is left out). */
function storeRow(kind: RowKind, fields: { id?: string; latestActivitySeq?: string; doneFrontierSeq?: string | null; marker?: string | null; latestMessageId?: string }): InboxItem {
  const id = fields.id ?? CONVERSATION;
  const common = {
    firstUnreadMessageId: null, firstMentionMessageId: null, unreadCount: 1, hasMention: false,
    readStateLatestActivitySeq: fields.marker ?? null,
    ...(fields.latestActivitySeq === undefined ? {} : { latestActivitySeq: fields.latestActivitySeq }),
    ...("doneFrontierSeq" in fields && fields.doneFrontierSeq !== undefined ? { doneFrontierSeq: fields.doneFrontierSeq } : {}),
  };
  if (kind === "thread") {
    return {
      kind: "thread", threadChannelId: id, parentMessageId: "parent-1", parentChannelId: "channel-parent", parentChannelName: "general",
      parentChannelType: "channel", parentMessagePreview: "hi", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
      latestActivityPreview: "hi", latestActivitySenderType: "user", latestActivitySenderId: "user-2", latestActivitySenderName: null,
      latestActivityMessageId: fields.latestMessageId ?? "message-1", lastActivityAt: "2026-12-07T00:00:00.000Z", replyCount: 0, lastReplyAt: null,
      isFollowing: true, taskNumber: null, taskStatus: null, taskClaimedByName: null, ...common,
    } as unknown as InboxItem;
  }
  return {
    kind, channelId: id, channelName: "general", channelType: kind === "dm" ? "dm" : "channel", lastMessageId: fields.latestMessageId ?? "message-1",
    lastMessageAt: "2026-12-07T00:00:00.000Z", lastMessagePreview: "hello", lastMessageSenderType: "user", lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice", ...common,
  } as unknown as InboxItem;
}

// ---- done_request -----------------------------------------------------------------

const DONE_PATHS = new Set(["/channels/inbox/done", "/channels/threads/done"]);

/** The Done writes sent, as the case states them (`api`'s base is `/api`). */
const doneWrites = (): Request[] => posts.filter((post) => DONE_PATHS.has(post.path)).map((post) => ({ method: "POST", path: `/api${post.path}`, body: post.body as Record<string, string> }));

function requestRow(contractCase: ContractCase): InboxItem {
  const { kind, id, doneFrontierSeq } = contractCase.given.row!;
  // A listed row: its latestActivitySeq is the frontier where there is one (what the display shows).
  return storeRow(kind, { id, latestActivitySeq: doneFrontierSeq ?? "1", ...(contractCase.given.row && "doneFrontierSeq" in contractCase.given.row ? { doneFrontierSeq } : {}), marker: doneFrontierSeq ?? null });
}

async function runRequest(contractCase: ContractCase, expect: Expectation): Promise<void> {
  const expected = expect.request!;
  const want = expected === null ? [] : [expected];

  const row = requestRow(contractCase);
  serveItems([]);
  resetInbox([row]);
  posts = [];
  await useInboxStore.getState().markDone(row, { accepted: row });
  await flushPromises();
  assert.deepEqual(doneWrites(), want, "markDone (this server)");

  posts = [];
  await markDoneOnServer(row, "server-other");
  assert.deepEqual(doneWrites(), want, "markDoneOnServer (another server's row)");
}

// ---- remote_done -------------------------------------------------------------------

function runRemote(contractCase: ContractCase, expect: Expectation): void {
  const rows = contractCase.given.rows!.map((row) => storeRow(row.kind, { latestActivitySeq: row.latestActivitySeq, doneFrontierSeq: row.latestActivitySeq ?? null, marker: row.latestActivitySeq ?? null }));
  resetInbox(rows);
  const step = contractCase.steps[0] as SyncStep;
  const before = visibleKeys();
  const judged = applySyncConversation(SERVER, CONVERSATION, { ...(step.done ? { done: step.done } : {}), ...(step.follow ? { follow: step.follow } : {}) });
  const outcome = !judged ? "cannotTell" : visibleKeys().length === 0 ? "removed" : "keptNewerActivity";
  assert.equal(outcome, expect.outcome);
  if (outcome !== "removed") assert.deepEqual(visibleKeys(), before, "the rows stay as they were");
  // Removed: the same Done hold as a Done pressed here, so a lagging list read does not bring the rows back.
  else for (const key of before) assert.ok(hasInboxLocalRowHold(key, clock()), `${key}: removed with a Done hold`);
}

// ---- done_frontier_hold --------------------------------------------------------------

// Date.now runs on (the store's waits need it to) from where each step puts it.
const realNow = Date.now.bind(Date);
let offset = 0;
const clock = () => realNow() + offset;
let caseStart = 0;
/** Put the clock at the step's virtual time (it only goes forward). */
function at(atMs: number) {
  const target = caseStart + atMs;
  if (clock() < target) offset += target - clock();
}

function liveMessage(kind: RowKind, quiet: boolean) {
  return {
    id: "message-live", channelId: CONVERSATION, seq: 9001, content: "hi", createdAt: "2026-12-07T00:00:01.000Z",
    ...(quiet ? { senderType: "system", senderId: null, quietForPeople: true } : { senderType: "user", senderId: "user-2", senderName: "alice" }),
    ...(kind === "thread" ? { conversationContext: { channelType: "thread", parentChannelId: "channel-parent" } } : {}),
  } as never;
}

function holdNow(key: string, given: InboxItem): HoldKind {
  if (hasInboxLocalRowHold(key, clock())) return "marker";
  return inboxDoneFrontierHoldKeepsOut(key, given as never, clock()) === true ? "frontier" : "none";
}

async function runHold(contractCase: ContractCase, checkpoints: readonly Checkpoint[], expect: Expectation): Promise<void> {
  const { kind, marker, doneFrontierSeq, latestMessageId } = contractCase.given.row!;
  const rowOf = (row: HoldRow) => storeRow(kind, { latestActivitySeq: row.doneFrontierSeq ?? "500", doneFrontierSeq: row.doneFrontierSeq, marker: row.marker, latestMessageId: row.latestMessageId });
  const given = rowOf({ marker: marker ?? null, latestMessageId: latestMessageId!, ...(doneFrontierSeq ? { doneFrontierSeq } : {}) });
  const key = getInboxItemKey(given);
  caseStart = clock();
  useMessageStore.setState({ currentUserId: "user-me" });
  serveItems([]);
  resetInbox([given]);
  let pressedAt: number | null = null;
  let shown: boolean | undefined;
  for (const [index, step] of (contractCase.steps as HoldStep[]).entries()) {
    if (step.act === "markDone") {
      pressedAt = step.atMs;
    } else if (step.act === "writeCommits" || step.act === "writeFails") {
      assert.notEqual(pressedAt, null, "a write follows markDone");
      at(pressedAt!);
      const fails = step.act === "writeFails";
      const writeAt = step.atMs;
      api.post = (async () => {
        at(writeAt);
        if (fails) throw new Error("the Done write failed");
        return { data: { ok: true } };
      }) as typeof api.post;
      // The list read the write does itself no longer lists the row (the view caught up for that read).
      serveItems([]);
      await useInboxStore.getState().markDone(given, { accepted: given, clickedAtMs: clock() });
      await flushPromises();
      at(writeAt);
      pressedAt = null;
    } else if (step.act === "answer") {
      at(step.atMs);
      serveItems([rowOf(step.row)]);
      await useInboxStore.getState().refreshInbox();
      await flushPromises();
      shown = visibleKeys().includes(key);
    } else {
      at(step.atMs);
      if (kind === "thread") useInboxStore.getState().receiveThreadReply(liveMessage(kind, step.quiet));
      else useInboxStore.getState().receiveChannelMessage(liveMessage(kind, step.quiet));
    }
    for (const checkpoint of checkpoints) {
      if (checkpoint.afterStep !== index + 1) continue;
      assert.notEqual(step.act, "markDone", "a checkpoint between markDone and its write");
      if (checkpoint.shown !== undefined) assert.equal(shown, checkpoint.shown, `shown after step ${index + 1}`);
      if (checkpoint.hold !== undefined) assert.equal(holdNow(key, given), checkpoint.hold, `hold after step ${index + 1}`);
    }
  }
  assert.equal(pressedAt, null, "a markDone without its write");
  if (expect.shown !== undefined) assert.equal(shown, expect.shown, "shown at the end");
  if (expect.hold !== undefined) assert.equal(holdNow(key, given), expect.hold, "hold at the end");
}

// ---- The loader -----------------------------------------------------------------------

async function run(contractCase: ContractCase, checkpoints: readonly Checkpoint[], expect: Expectation): Promise<void> {
  if (contractCase.rule === "done_request") await runRequest(contractCase, expect);
  else if (contractCase.rule === "remote_done") runRemote(contractCase, expect);
  else await runHold(contractCase, checkpoints, expect);
}

function skipReason(contractCase: ContractCase): string | null {
  if (!KNOWN_FORMAT_VERSIONS.has(contractCase.formatVersion)) return `formatVersion ${contractCase.formatVersion} is not one this loader knows`;
  const gap = contractCase.knownGaps?.find((entry) => entry.client === "web");
  return gap ? `web knownGap: ${gap.reason}` : null;
}

beforeEach(() => {
  offset = 0;
  posts = [];
  vi.spyOn(Date, "now").mockImplementation(clock);
  api.post = (async (path: string, body: unknown) => {
    posts.push({ path, body });
    return { data: { ok: true } };
  }) as typeof api.post;
});

afterEach(() => {
  vi.restoreAllMocks();
  api.post = originalPost;
  api.get = originalGet;
  useMessageStore.setState({ currentUserId: null });
  resetInbox();
});

describe("activity done contract cases", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

  it("finds the case files", () => {
    assert.ok(cases.length > 0, `no cases in ${casesDir}`);
  });

  for (const { name, value } of cases) {
    it(`${name} is valid against case.schema.json`, () => {
      assert.equal(validate(value), true, JSON.stringify(validate.errors));
      assert.equal(`${value.id}.json`, name);
    });
  }

  for (const { value } of cases) {
    const skip = skipReason(value);
    if (skip) {
      it.skip(`${value.id} (skipped: ${skip})`, () => {});
      continue;
    }
    if (value.status === "pending-product-decision") {
      const web = value.decision?.candidates.find((candidate) => candidate.currentBehaviourOf.includes("web"));
      it.skip(`${value.id} (not agreed yet: ${value.decision?.question})`, () => {});
      it(`${value.id}: web is still "${web?.id}"`, async () => {
        assert.ok(web, "a case not agreed yet names web's current behaviour");
        await run(value, web.checkpoints ?? [], web.expect);
      });
      continue;
    }
    it(`${value.id} (${value.rule})`, () => run(value, value.checkpoints ?? [], value.expect!));
  }
});
