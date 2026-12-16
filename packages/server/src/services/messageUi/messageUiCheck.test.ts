// The process that checks a generated view (#proj-chat:#74): it really runs
// here. What it may not do is tested by trying it from that process's side.
import assert from "node:assert/strict";
import { test } from "vitest";
import { __runMessageUiCheckForTests, checkMessageUiInWorker } from "./messageUiCheck";
import { messageUiSendFromCheck } from "./messageUiService";

const VIEW = `export default function V() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>Count {n}</button>; }`;

test("a view is compiled, run and probed in another process, which answers with its sanitized first render", async () => {
  const outcome = await checkMessageUiInWorker(VIEW);
  assert.equal(outcome.kind, "answer");
  if (outcome.kind !== "answer") return;
  assert.equal(outcome.answer.ok, true);
  assert.equal(outcome.answer.snapshot?.root.tag, "button");
  assert.deepEqual(outcome.answer.snapshot?.root.children, ["Count ", "0"]);
  assert.deepEqual([outcome.answer.sharedKeys, outcome.answer.wakeRules, outcome.answer.imports], [[], 0, []]);
  const decided = messageUiSendFromCheck(VIEW, outcome);
  assert.equal(decided.ok, true);
});

test("what Sprout strips is never stored: a view with a script, an iframe or a javascript: link is refused, not posted without them", async () => {
  const outcome = await checkMessageUiInWorker(
    `export default function V() { return <div><script>alert(1)</script><iframe src="https://example.com" /><a href="javascript:alert(1)">x</a><p>kept</p></div>; }`,
  );
  assert.equal(outcome.kind, "answer");
  if (outcome.kind !== "answer") return;
  // Sprout reports what it dropped, so the send is refused rather than stored without it.
  assert.equal(outcome.answer.ok, false);
  assert.equal(outcome.answer.snapshot, null);
  const decided = messageUiSendFromCheck("x", outcome);
  assert.equal(decided.ok, false);
  if (!decided.ok) assert.equal(decided.refusal.body.code, "message_ui_invalid");
});

test("the process is killed at its deadline, and that is the view's cost", async () => {
  const outcome = await __runMessageUiCheckForTests(VIEW, 1);
  assert.deepEqual(outcome, { kind: "exceeded", reason: "timeout" });
});

test("an endless loop in a view ends inside Sprout's sandbox, well before the deadline", async () => {
  const started = Date.now();
  const outcome = await checkMessageUiInWorker("export default function V() { for (;;) {} }");
  assert.equal(outcome.kind, "answer");
  if (outcome.kind === "answer") assert.ok(outcome.answer.codes.includes("INTERRUPTED"), outcome.answer.codes.join(","));
  assert.ok(Date.now() - started < 5000);
});

test("past two running and eight waiting, the check is unavailable instead of queued without bound", async () => {
  const outcomes = await Promise.all(Array.from({ length: 14 }, () => checkMessageUiInWorker(VIEW)));
  const busy = outcomes.filter((outcome) => outcome.kind === "unavailable" && outcome.reason === "busy").length;
  const answered = outcomes.filter((outcome) => outcome.kind === "answer").length;
  assert.deepEqual([answered, busy], [10, 4]);
});
