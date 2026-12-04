// Worker v1: the daemon's Focus claims in their own store (workerFocusStore.ts),
// out of the parent's worker-inbox.json: a `v: 1` inbox file is migrated on the
// first read by either side; a `v: 2` one still reads in an older daemon's
// reader (with no focus held, and a rollback's `v: 1` file back is migrated
// again, its claims the ones that count); a Focus change never rewrites the inbox.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@botiverse/raft-shared";
import { agentStateFile, readPlainSmallFile } from "../agentStateFiles";
import { WORKER_FOCUS_FILE, WorkerFocusStore, type WorkerFocusHeld } from "./workerFocusStore";
import { WorkerParentInbox } from "./workerParentInbox";

const AGENT = "agent-1";
const message = (id: string) => ({ message_id: id, channel_type: "channel", channel_name: "eng", sender_type: "human", sender_name: "bob", content: id, seq: 7 }) as unknown as AgentMessage;

/** A worker-inbox.json as a daemon before the store wrote it (`v: 1`, its Focus claims in `focusHeld`). */
const V1_FILE = {
  v: 1,
  items: [{ itemId: "i-1", target: "worker:w1", worker: "w1", object: "#eng:#7", createdAt: "2026-11-26T10:00:00.000Z", head: "w1 (#eng:#7) ended.", summary: "ended", read: false }],
  progress: [{ itemId: "p-1", target: "worker:w2", worker: "w2", object: "#eng:#8", createdAt: "2026-11-26T10:01:00.000Z", text: "Drafting.", seen: false }],
  focusHeld: [{ worker: "w2", target: "#eng:#8", restore: ["#mine:11111111"] }, { worker: "w3", target: "#eng:#9" }, { worker: 3 }],
  handBack: [{ message: message("m-1"), worker: "w1", object: "#eng:#7" }],
  handedBack: ["m-0"],
  notes: [{ worker: "w1", targets: ["#eng:#7"], endedAt: "2026-11-26T10:02:00.000Z", text: "Waiting on @bob." }],
};

/**
 * The reader of a daemon before the store (workerParentInbox.ts `readRecord` at
 * 9a7451556), verbatim but for taking the text: what an older daemon reads after
 * a rollback.
 */
function readRecordBeforeTheStore(text: string | null) {
  type ParentRecord = { items: Array<{ target: string; head: string }>; progress: Array<{ target: string; text: string }>; focusHeld: Array<{ worker: string; target: string; restore?: string[] }>; handBack: Array<{ message: AgentMessage }>; handedBack: string[]; notes: Array<{ targets: string[]; text: string }> };
  const empty = (): ParentRecord => ({ items: [], progress: [], focusHeld: [], handBack: [], handedBack: [], notes: [] });
  if (text === null) return empty();
  try {
    const parsed = JSON.parse(text) as Partial<ParentRecord> | null;
    if (!parsed || typeof parsed !== "object") return empty();
    return {
      items: Array.isArray(parsed.items) ? parsed.items.filter((item) => item && typeof item.target === "string" && typeof item.head === "string") : [],
      progress: Array.isArray(parsed.progress) ? parsed.progress.filter((each) => each && typeof each.target === "string" && typeof each.text === "string") : [],
      focusHeld: Array.isArray(parsed.focusHeld) ? parsed.focusHeld.filter((each) => each && typeof each.worker === "string" && typeof each.target === "string") : [],
      handBack: Array.isArray(parsed.handBack) ? parsed.handBack.filter((entry) => entry && entry.message && typeof entry.message === "object") : [],
      handedBack: Array.isArray(parsed.handedBack) ? parsed.handedBack.filter((id): id is string => typeof id === "string") : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes.filter((note) => note && Array.isArray(note.targets) && typeof note.text === "string") : [],
    };
  } catch {
    return empty();
  }
}

function dirs() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-focus-store-"));
  const inboxFile = agentStateFile(dataDir, AGENT, "worker-inbox.json");
  const focusFile = agentStateFile(dataDir, AGENT, WORKER_FOCUS_FILE);
  return {
    dataDir,
    inboxFile,
    focusFile,
    writeInbox: (value: unknown) => writeFileSync(inboxFile, `${JSON.stringify(value)}\n`),
    inboxJson: () => JSON.parse(readFileSync(inboxFile, "utf8")) as Record<string, unknown>,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

const MIGRATED_HELD = [{ worker: "w2", target: "#eng:#8", restore: ["#mine:11111111"] }, { worker: "w3", target: "#eng:#9" }];

test("a v1 worker-inbox.json is migrated on the first read, whichever side reads first: its focus moves to worker-focus.json, the rest stays as it was in a v2 file", () => {
  for (const first of ["inbox", "store"] as const) {
    const d = dirs();
    try {
      d.writeInbox(V1_FILE);
      if (first === "inbox") assert.deepEqual(new WorkerParentInbox(d.dataDir).rows(AGENT), [{ target: "worker:w1", unread: 1, object: "#eng:#7", summary: "ended" }], first);
      assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), MIGRATED_HELD, first);
      // The inbox file: v2, no focus, everything else as the v1 file had it.
      const { v: _v1, focusHeld: _held, ...rest } = V1_FILE;
      assert.deepEqual(d.inboxJson(), { ...rest, v: 2 }, first);
      assert.deepEqual(JSON.parse(readFileSync(d.focusFile, "utf8")), { v: 1, held: MIGRATED_HELD }, first);
      // The inbox reads it all after the migration (a new daemon's next start too).
      const inbox = new WorkerParentInbox(d.dataDir);
      assert.equal(inbox.read(AGENT, "worker:w1")?.items[0]?.head, "w1 (#eng:#7) ended.", first);
      assert.deepEqual(inbox.pendingHandBack(AGENT).map((entry) => entry.message.message_id), ["m-1"], first);
      assert.equal(inbox.serverDelivery(AGENT, "m-0"), "drop", first);
      assert.equal(inbox.noteFor(AGENT, "#eng:#7")?.text, "Waiting on @bob.", first);
      assert.equal(inbox.progressOf(AGENT, "worker:w2")?.text, "Drafting.", first);
      // Migrated once: a later change of the store is not undone by a second read.
      new WorkerFocusStore(d.dataDir).releaseFocus(AGENT, "w3");
      assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [MIGRATED_HELD[0]], first);
      new WorkerParentInbox(d.dataDir).rows(AGENT);
      assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [MIGRATED_HELD[0]], first);
    } finally {
      d.cleanup();
    }
  }
});

test("a v2 worker-inbox.json read by the reader before the store (a rollback): everything but focus reads as before; the v1 file it writes back is migrated again, its focus the one that counts", () => {
  const d = dirs();
  try {
    const inbox = new WorkerParentInbox(d.dataDir);
    const store = new WorkerFocusStore(d.dataDir);
    inbox.addItem(AGENT, { target: "worker:w1", worker: "w1", object: "#eng:#7", head: "w1 (#eng:#7) ended.", summary: "ended" });
    inbox.setProgress(AGENT, { target: "worker:w2", worker: "w2", object: "#eng:#8", text: "Drafting." });
    // m-0 handed back and taken (a re-send of it is dropped); m-1 still waits.
    inbox.addHandBack(AGENT, [{ message: message("m-0"), worker: "w1", object: "#eng:#7" }, { message: message("m-1"), worker: "w1", object: "#eng:#7" }]);
    inbox.handedBack(AGENT, "m-0");
    inbox.leaveNote(AGENT, { worker: "w1", targets: ["#eng:#7"], endedAt: "2026-11-26T10:02:00.000Z", text: "Waiting on @bob." });
    store.holdFocus(AGENT, { worker: "w2", target: "#eng:#8" });
    const text = readFileSync(d.inboxFile, "utf8");
    assert.equal(JSON.parse(text).v, 2);
    const old = readRecordBeforeTheStore(text);
    assert.deepEqual(old.items.map((item) => item.head), ["w1 (#eng:#7) ended."]);
    assert.deepEqual(old.progress.map((each) => each.text), ["Drafting."]);
    assert.deepEqual(old.handBack.map((entry) => entry.message.message_id), ["m-1"]);
    assert.deepEqual(old.handedBack, ["m-0"]);
    assert.deepEqual(old.notes.map((note) => note.text), ["Waiting on @bob."]);
    // The rollback's only loss: the older daemon holds no Focus claim (it does not unfocus #eng:#8; see migrateLegacyFocus).
    assert.deepEqual(old.focusHeld, []);
    // The older daemon focuses for a Worker of its own and writes its record back (`v: 1`, as it always did).
    d.writeInbox({ v: 1, ...old, focusHeld: [{ worker: "w9", target: "#eng:#99" }] });
    // Rolled forward: the v1 file is the newer word, the store's stale claim (#eng:#8) goes.
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [{ worker: "w9", target: "#eng:#99" }]);
    assert.equal(d.inboxJson().v, 2);
    assert.equal("focusHeld" in d.inboxJson(), false);
    assert.deepEqual(new WorkerParentInbox(d.dataDir).rows(AGENT).map((row) => row.target), ["worker:w1"]);
  } finally {
    d.cleanup();
  }
});

test("focus is persisted on its own: a Focus change writes worker-focus.json only, never the inbox file; it survives a restart; a deleted parent's goes", () => {
  const d = dirs();
  try {
    const inbox = new WorkerParentInbox(d.dataDir);
    inbox.addItem(AGENT, { target: "worker:w1", worker: "w1", object: "#eng:#7", head: "w1 (#eng:#7) ended.", summary: "ended" });
    const before = { text: readFileSync(d.inboxFile, "utf8"), mtimeMs: statSync(d.inboxFile).mtimeMs };
    const store = new WorkerFocusStore(d.dataDir);
    store.holdFocus(AGENT, { worker: "w2", target: "#eng:#8", restore: ["#mine:11111111"] });
    store.holdFocus(AGENT, { worker: "w3", target: "#eng:#9" });
    assert.equal(store.forgetFocusTargets(AGENT, ["#MINE:11111111"]), true);
    store.releaseFocus(AGENT, "w3");
    assert.deepEqual({ text: readFileSync(d.inboxFile, "utf8"), mtimeMs: statSync(d.inboxFile).mtimeMs }, before, "the inbox file is not rewritten");
    assert.deepEqual(JSON.parse(readFileSync(d.focusFile, "utf8")), { v: 1, held: [{ worker: "w2", target: "#eng:#8", restore: [] }] });
    // An inbox change carries no focus.
    inbox.addItem(AGENT, { target: "worker:w2", worker: "w2", object: "#eng:#8", head: "w2 (#eng:#8) ended.", summary: "ended" });
    assert.equal("focusHeld" in d.inboxJson(), false);
    // A restart (new instances): both read back.
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [{ worker: "w2", target: "#eng:#8", restore: [] }]);
    assert.equal(new WorkerParentInbox(d.dataDir).rows(AGENT).length, 2);
    // A parent with no inbox file at all: the store works alone.
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf("agent-2"), []);
    // The parent is deleted.
    store.forgetParent(AGENT);
    assert.equal(existsSync(d.focusFile), false);
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), []);
  } finally {
    d.cleanup();
  }
});

test("an inbox change to a v1 file before the store's first read keeps the focus (the inbox migrates before it reads, so its v2 write cannot drop it)", () => {
  const d = dirs();
  try {
    d.writeInbox(V1_FILE);
    const inbox = new WorkerParentInbox(d.dataDir);
    inbox.addItem(AGENT, { target: "worker:w2", worker: "w2", object: "#eng:#8", head: "w2 (#eng:#8) ended.", summary: "ended" });
    assert.equal(d.inboxJson().v, 2);
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), MIGRATED_HELD);
    assert.deepEqual(inbox.rows(AGENT).map((row) => row.target), ["worker:w1", "worker:w2"]);
  } finally {
    d.cleanup();
  }
});

test("an inbox file of an unknown version (a later format, read after a rollback) is left byte-identical, and the store keeps its claims", () => {
  for (const v of [3, undefined, "1"]) {
    const d = dirs();
    try {
      new WorkerFocusStore(d.dataDir).holdFocus(AGENT, { worker: "w2", target: "#eng:#8" });
      const { v: _v1, ...rest } = V1_FILE;
      d.writeInbox(v === undefined ? rest : { ...rest, v });
      const before = readFileSync(d.inboxFile, "utf8");
      assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [{ worker: "w2", target: "#eng:#8" }], String(v));
      assert.equal(readFileSync(d.inboxFile, "utf8"), before, String(v));
    } finally {
      d.cleanup();
    }
  }
});

// ── #22: one claim per Worker and conversation ──

// The reader of the store before #22 (workerFocusStore.ts at b0b373b9b, verbatim): what part 8's daemon reads.
/** The entries of a `focusHeld` list as the inbox's reader took them (one with a worker and a target). */
function heldEntriesBefore22(value: unknown): WorkerFocusHeld[] {
  return Array.isArray(value) ? value.filter((each) => each && typeof each.worker === "string" && typeof each.target === "string") : [];
}

/** An unreadable record reads as none held: the next end, or the parent's next session, has nothing to let go. */
function readHeldBefore22(file: string): WorkerFocusHeld[] {
  const text = readPlainSmallFile(file, 256 * 1024);
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text) as { held?: unknown } | null;
    return parsed && typeof parsed === "object" ? heldEntriesBefore22(parsed.held) : [];
  } catch {
    return [];
  }
}

test("a Worker's claims are kept per conversation: a second one keeps the first, each is released alone; the file reads in the store before #22, and its file reads here", () => {
  const d = dirs();
  try {
    const store = new WorkerFocusStore(d.dataDir);
    store.holdFocus(AGENT, { worker: "w1", target: "#eng:#7", restore: ["#mine:11111111"] });
    store.holdFocus(AGENT, { worker: "w1", target: "#eng:abcd1234" });
    store.holdFocus(AGENT, { worker: "w1", target: "#ENG:#7" });
    assert.deepEqual(store.focusHeldOf(AGENT), [{ worker: "w1", target: "#eng:abcd1234" }, { worker: "w1", target: "#ENG:#7" }], "the same conversation again replaces its claim; another one is kept");
    // The store before #22 reads both claims (one Worker, two entries).
    assert.deepEqual(readHeldBefore22(d.focusFile), store.focusHeldOf(AGENT));
    store.releaseFocus(AGENT, "w1", "#eng:#7");
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [{ worker: "w1", target: "#eng:abcd1234" }]);
    store.releaseFocus(AGENT, "w1");
    assert.deepEqual(store.focusHeldOf(AGENT), [], "without a target: every claim of the Worker");
    // A file the store before #22 wrote (one entry per Worker) reads here as it was.
    writeFileSync(d.focusFile, `${JSON.stringify({ v: 1, held: [{ worker: "w2", target: "#eng:#8", restore: ["#mine:2"] }] })}\n`);
    assert.deepEqual(new WorkerFocusStore(d.dataDir).focusHeldOf(AGENT), [{ worker: "w2", target: "#eng:#8", restore: ["#mine:2"] }]);
  } finally {
    d.cleanup();
  }
});
