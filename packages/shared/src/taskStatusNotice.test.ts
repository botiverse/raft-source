// The task status line's structure (taskStatusNotice.ts): its shared vectors
// (which the web and the mobile App also run), and the English record a
// server writes from it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTaskStatusLine, parseTaskStatusLine, TASK_STATUS_LINE_LABEL } from "./agentText/taskStatusLine";
import {
  readTaskStatusNotice,
  taskStatusNoticeEnglish,
  taskStatusNoticeGlyph,
  taskStatusNoticeMetadata,
  TASK_STATUS_NOTICE_STATUSES,
} from "./taskStatusNotice";

const here = dirname(fileURLToPath(import.meta.url));
const vectorBytes = readFileSync(join(here, "taskStatusNotice.v1.vector.json"));
const vectors = JSON.parse(vectorBytes.toString("utf8")) as {
  contract: string;
  cases: Array<{ name: string; metadata: unknown; verdict: "accept" | "refuse"; parsed?: unknown; english?: string }>;
};

const ada = { kind: "agent" as const, id: "3f2a1c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", fallback: "Ada" };

test("the vector file is the one the App was given (re-record its sha256 and tell Lagoon when it changes)", () => {
  assert.equal(vectors.contract, "task-status.v1");
  const recorded = readFileSync(join(here, "taskStatusNotice.v1.vector.sha256"), "utf8").trim().split(/\s+/);
  assert.equal(recorded[1], "taskStatusNotice.v1.vector.json");
  assert.equal(createHash("sha256").update(vectorBytes).digest("hex"), recorded[0],
    "taskStatusNotice.v1.vector.json changed: re-record with `sha256sum taskStatusNotice.v1.vector.json > taskStatusNotice.v1.vector.sha256` in packages/shared/src and tell the App owner (Lagoon) to re-sync.");
  const names = vectors.cases.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "case names are unique");
  // Every status this version names has an accepted case.
  const accepted = new Set(vectors.cases.flatMap((entry) => (entry.verdict === "accept" ? [(entry.parsed as { status: string }).status] : [])));
  assert.deepEqual([...accepted].sort(), [...TASK_STATUS_NOTICE_STATUSES].sort());
  assert.ok(vectors.cases.some((entry) => entry.verdict === "refuse"));
});

test("cases[]: each verdict, read notice and English record is the reader's", () => {
  for (const vector of vectors.cases) {
    const parsed = readTaskStatusNotice(vector.metadata);
    if (vector.verdict === "refuse") {
      assert.equal(parsed, null, `${vector.name}: expected a refusal`);
      continue;
    }
    assert.ok(parsed, `${vector.name}: expected it to be read`);
    assert.deepEqual(parsed, vector.parsed, vector.name);
    assert.equal(taskStatusNoticeEnglish(parsed).content, vector.english, `${vector.name}: the English record`);
    // What a server wrote reads back as written.
    assert.deepEqual(readTaskStatusNotice(JSON.parse(JSON.stringify(parsed))), parsed, `${vector.name}: round trip`);
  }
});

test("every status this version names has the English label the record uses", () => {
  for (const status of TASK_STATUS_NOTICE_STATUSES) assert.ok(TASK_STATUS_LINE_LABEL[status], status);
});

test("the Server's builder: the record is the line it always wrote, and the daemon still reads it back", () => {
  for (const status of TASK_STATUS_NOTICE_STATUSES) {
    const reason = status === "backlog" ? "waits for the server-side record" : undefined;
    const notice = taskStatusNoticeMetadata({ taskNumber: 12, actor: ada, status, title: "Ship it", backlogReason: reason });
    assert.ok(notice, status);
    assert.deepEqual(taskStatusNoticeEnglish(notice), formatTaskStatusLine("Ada", 12, "Ship it", status, reason), status);
    assert.deepEqual(parseTaskStatusLine(taskStatusNoticeEnglish(notice).content), { actorName: "Ada", taskNumber: 12, status });
    // The glyph a client puts before its own wording is the record's.
    const glyph = taskStatusNoticeGlyph(status);
    if (status === "backlog") assert.equal(glyph, null);
    else assert.ok(glyph && taskStatusNoticeEnglish(notice).content.startsWith(`${glyph} Ada `), status);
  }
});

test("the Server's builder gives no structure where a reader would refuse it (the row keeps its English only)", () => {
  const input = { taskNumber: 12, actor: ada, status: "done", title: "Ship it" };
  assert.equal(taskStatusNoticeMetadata({ ...input, status: "cancelled" }), null);
  assert.equal(taskStatusNoticeMetadata({ ...input, actor: { ...ada, id: "not-a-uuid" } }), null);
  assert.equal(taskStatusNoticeMetadata({ ...input, actor: { ...ada, fallback: "" } }), null);
  assert.equal(taskStatusNoticeMetadata({ ...input, title: "" }), null);
  assert.equal(taskStatusNoticeMetadata({ ...input, status: "backlog", backlogReason: "x".repeat(501) }), null);
  // A reason only travels with a move to Backlog; a blank one is no reason.
  assert.equal(taskStatusNoticeMetadata({ ...input, backlogReason: "later" })?.backlogReason, undefined);
  assert.equal(taskStatusNoticeMetadata({ ...input, status: "backlog", backlogReason: "" })?.backlogReason, undefined);
});
