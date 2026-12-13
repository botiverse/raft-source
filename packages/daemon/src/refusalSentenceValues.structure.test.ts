// What may stand inside a refusal the Computer answers a `raft` command with
// (#wg-ax:#81). The CLI prints the answer's `error` after `Error: ` as it
// comes, and it cannot fold it: a Worker refusal holds two lines by design
// (the sentence, then `Next: …`). So each value someone else chose (a target
// the caller named, a Worker's name, a stored record's field, an App's or the
// Server's words) is folded where the Computer composes the sentence.
//
// This test reads the files an answer's text is written in (ANSWER_FILES) and
// starts at each place that is one:
//
//   - `error`, `suggestedNextAction`, `suggested_next_action` or `refused` of an object, written in it or assigned later
//     (`body.error = …`), and `message` of an object that has a `code` or a `status` and no `error`,
//   - the `text` of a refused check (`{ ok: false, text }`),
//   - the sentence given to `refused(…)` (the Worker API, a delegate row) or `refusalResponse(…)`,
//   - the `text` of a refused scope decision (`{ kind: "refuse", text }`) and of a `new WorkerStartRefused(…)`,
//   - the message `WorkerStartRefused` and `WorkerStartFailed` give `super(…)`,
//   - in a text file (TEXT_FILES: worker/workerText.ts, agentProxyRefusalText.ts), the result of every exported function,
//     declared or an arrow (`export const fooText = (o) => …`), and every exported text.
//
// From there it walks the expression to its leaves (testing/refusalSentenceScan.ts:
// through templates, `? :`, `+`, a local `const`, a function of the same file,
// lists and what is pushed onto them). Each leaf must be safe by its shape (a
// literal, a number, an imported SCREAMING_CASE constant, a count of a list,
// an answer's HTTP status, a fold imported from the shared package) or listed in
// refusalSentenceValues.allowed.ts with the class that says why it needs none.
// A function imported from a text file folds what it is given; any other
// imported function is taken as Raft's own text around its arguments, so each
// argument is read as if it stood in the sentence.
//
// What it does not see: a sentence that reaches an answer through a field or a
// method (listed as W, with where it is composed), a type that is wrong about
// what a name holds (a count is trusted by the declared type), and a new file that answers
// the CLI (the last test pins what the proxy writes). The rows of
// columnZeroGuard.test.ts ("Refusals") print the sentences with hostile values.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ALLOWED_REFUSAL_VALUES, REFUSAL_VALUE_CLASSES } from "./refusalSentenceValues.allowed";
import { rawRefusalValues, REFUSAL_FOLDS, type RefusalScanOptions } from "./testing/refusalSentenceScan";

const SOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Files whose every exported function builds text an answer may carry. */
const TEXT_FILES = new Set(["agentProxyRefusalText.ts", "worker/workerText.ts"]);
/** The text files as the other files import them. */
const FOLDING_MODULES = new Set(["./agentProxyRefusalText", "./workerText", "./worker/workerText"]);

/** The files that write an answer the CLI prints: the proxy, what it answers from, and everything under worker/. */
function answerFiles(): string[] {
  const worker = readdirSync(path.join(SOURCE_ROOT, "worker")).filter((name) => /\.ts$/.test(name) && !/\.(test|fixture)\.ts$/.test(name)).map((name) => `worker/${name}`);
  return ["agentCredentialProxy.ts", "agentProxyLaunchLifecycle.ts", "agentProxyRefusalText.ts", "procJobs.ts", ...worker].sort();
}

const optionsFor = (file: string): RefusalScanOptions => ({ textFile: TEXT_FILES.has(file), foldingModules: FOLDING_MODULES });

const WHAT_TO_WRITE = [
  "If the caller, a stored record, an App or the Server can choose the value (a target, a name, a path, a rule, a message of theirs):",
  "  fold it where it stands: `${one(value)}`, with `import { workerOneLine as one } from \"@botiverse/raft-shared\"` (only that import is a fold);",
  "  a whole object or list handed to a shared text builder: workerOneLineValues(value); a value shown in quotes: quoteAgentOneLineText(value).",
  "  Raft's own line breaks in the sentence (the `Next:` line) stay as you wrote them.",
  "If it holds no line break by what it is, add it to ALLOWED_REFUSAL_VALUES (refusalSentenceValues.allowed.ts) under its file, with its class:",
  ...Object.entries(REFUSAL_VALUE_CLASSES).map(([letter, meaning]) => `    ${letter}: ${meaning}`),
  "Then give the sentence a row in columnZeroGuard.test.ts (\"Refusals\").",
].join("\n");

test("a refusal's sentence holds only a folded value, a constant, or a value listed with why it needs no fold", () => {
  const counted = new Map<string, number>();
  const where = new Map<string, string>();
  const files = answerFiles();
  assert.ok(files.length > 25, `scanned ${files.length} files`);
  for (const file of files) {
    for (const hit of rawRefusalValues(readFileSync(path.join(SOURCE_ROOT, file), "utf8"), file, optionsFor(file))) {
      const key = `${file}\t${hit.expression}`;
      counted.set(key, (counted.get(key) ?? 0) + 1);
      where.set(key, `${where.get(key) ?? `packages/daemon/src/${file}`}:${hit.line} (in ${hit.root})`);
    }
  }
  const allowed = new Map<string, number>();
  for (const [file, entries] of Object.entries(ALLOWED_REFUSAL_VALUES)) {
    for (const [letter, expressions] of Object.entries(entries)) {
      assert.ok(letter in REFUSAL_VALUE_CLASSES, `${file}: unknown class ${letter}`);
      for (const entry of expressions ?? []) {
        const [, expression, times] = /^(.*?)(?: ×(\d+))?$/s.exec(entry)!;
        const key = `${file}\t${expression}`;
        // One text can stand for different values at different lines of a file: it is then listed under each class, and the counts add up.
        allowed.set(key, (allowed.get(key) ?? 0) + (times ? Number(times) : 1));
      }
    }
  }
  const unlisted = [...counted].filter(([key, count]) => (allowed.get(key) ?? 0) < count).map(([key, count]) => {
    const listed = allowed.get(key) ?? 0;
    return `${where.get(key)}: \`${key.split("\t")[1]}\` ${listed === 0 ? "is not folded and not listed" : `stands ${count} times, listed ${listed}`}`;
  });
  assert.deepEqual(unlisted, [], `a raw value in a refusal's sentence.\n${WHAT_TO_WRITE}\n`);
  const stale = [...allowed].filter(([key, count]) => (counted.get(key) ?? 0) < count).map(([key, count]) => `${key.replace("\t", ": `")}\` listed ${count} times, found ${counted.get(key) ?? 0}`);
  assert.deepEqual(stale, [], "ALLOWED_REFUSAL_VALUES lists a value no refusal holds any more: remove it or lower its count");
});

test("the scan sees a raw value wherever a refusal's text is written, and passes a folded one", () => {
  // Every fixture imports the folds as the daemon's files do: a fold is one only when it is that import.
  const FOLDS = 'import { workerOneLine as one, workerOneLineValues, quoteAgentOneLineText, MAX_HELD, NEXT_STEP } from "@botiverse/raft-shared";\n';
  const scan = (code: string, options: Partial<RefusalScanOptions> = {}) => rawRefusalValues(`${FOLDS}${code}`, "fixture.ts", { textFile: false, foldingModules: FOLDING_MODULES, ...options }).map((hit) => hit.expression);
  // A raw value: in `error`, in the next step, in refused(…), in a scope decision, in a start refusal's text and message.
  assert.deepEqual(scan("const a = (target: string) => ({ status: 404, body: { error: `No Worker holds ${target}.\\nNext: raft worker list` } });"), ["target"]);
  assert.deepEqual(scan("const a = (p: string) => ({ body: { error: 'x', suggestedNextAction: `run ${p} instead`, suggested_next_action: 'retry: ' + p } });"), ["p", "p"]);
  assert.deepEqual(scan("function f(to: string) { return refused(`No Worker holds ${to}.`, 404); }"), ["to"]);
  assert.deepEqual(scan("function f(o: string) { return { kind: 'refuse', text: `${o} is outside it.` }; }"), ["o"]);
  assert.deepEqual(scan("function f(m: string) { throw new WorkerStartRefused('worker_model_unknown', { text: `no model ${m}` }); }"), ["m"]);
  assert.deepEqual(scan("class WorkerStartFailed extends Error { constructor(target: string, reason: string, options?: object) { super(`The Worker for ${target} did not start (${reason}).`, options); } }"), ["target", "reason"]);
  // Behind a local const, a function of the file, a ternary, a list that is joined, and what is pushed onto a list.
  assert.deepEqual(scan("function f(name: string) { const sentence = `No job named ${name}`; return { error: sentence }; }"), ["name"]);
  assert.deepEqual(scan("function text(who: string) { return `ask ${who}`; } function f(who: string) { return { error: text(who) }; }"), ["who"]);
  assert.deepEqual(scan("function f(a: string[], b: string) { const lines = [`first ${b}`]; lines.push(`also ${a.join(', ')}`); return { error: lines.join('\\n') }; }"), ["b", "a"]);
  assert.deepEqual(scan("function f(held: string[]) { return { error: held.map((each) => `raft task read \"${each}\"`).join(' or ') }; }"), ["each"]);
  // The sentence of a delegate row is its second argument; the code and the holder are not read.
  assert.deepEqual(scan("function f(code: string, why: string, who: string) { const refused = (code: string, error: string, holder?: string) => ({ code, error, holder }); return refused(code, `held: ${why}`, who); }"), ["error", "why"]);
  // An imported builder is Raft's own text around its arguments; one of a text file folds what it is given.
  assert.deepEqual(scan("import { noWorkerHoldsRefusal } from '@botiverse/raft-shared'; function f(to: string) { return refused(noWorkerHoldsRefusal(to)); }"), ["to"]);
  assert.deepEqual(scan("import { noWorkerHoldsRefusal } from '@botiverse/raft-shared'; function f(to: string) { return refused(noWorkerHoldsRefusal(one(to))); }"), []);
  assert.deepEqual(scan("import { workerProcText } from './workerText'; function f(view: { parentHandle: string }) { return { kind: 'refuse', text: workerProcText(view.parentHandle) }; }"), []);
  // JSON.stringify, trim and a slice are not folds: a break of U+0085, U+2028 or U+2029 passes all three.
  assert.deepEqual(scan("function f(given: string) { return { error: `got ${JSON.stringify(given)} ${given.trim()} ${given.slice(0, 80)}` }; }"), ["JSON.stringify(given)", "given", "given"]);
  // Safe by shape.
  assert.deepEqual(scan("function f(o: string, n: number[], held: string[]) { return { error: `${one(o)} is with ${quoteAgentOneLineText(o)}: ${n.length} of ${MAX_HELD}, HTTP ${res.status}. ${held.map(one).join(', ')}${ok ? '' : `\\nNext: ${NEXT_STEP}`}` }; }"), []);
  // (a) An answer's text set by assignment, after the object was made.
  assert.deepEqual(scan("function f(t: string) { const body: Record<string, unknown> = {}; body.error = `No job named ${t}`; body['suggested_next_action'] = t; return body; }"), ["t", "t"]);
  // (b) A SCREAMING_CASE name is Raft's constant when it is imported, or when this file declares it from literals; not when it holds a value.
  assert.deepEqual(scan("function f(req: { body: { target: string } }) { const TARGET = req.body.target; return { error: `No Worker holds ${TARGET}.` }; }"), ["req.body.target"]);
  assert.deepEqual(scan("const LIMITS = { most: 5, word: 'five' }; const NEXT = 'Next: raft worker list'; function f() { return { error: `at most ${LIMITS.most} (${LIMITS.word}).\\n${NEXT} ${UNDECLARED}` }; }"), ["UNDECLARED"]);
  assert.deepEqual(scan("const SEEN = { last: process.env.RAFT_LAST }; function f() { return { error: `seen ${SEEN.last}` }; }"), ["process.env.RAFT_LAST"]);
  // (c) `.status` is a number on an answer, `.length` and `.size` on a list, a set or a text; on any other object they are what it holds.
  assert.deepEqual(scan("function f(body: { status: string; length: string; size: string }, names: readonly string[], seen: Set<string>, text: string) { return { error: `${body.status} ${body.length} ${body.size} ${names.length} ${seen.size} ${text.length} ${[1, 2].length} ${names.filter(Boolean).length} HTTP ${upstream.status} ${response.status}` }; }"), ["body.status", "body.length", "body.size"]);
  assert.deepEqual(scan("function f(parsed: Record<string, unknown>, job: { status: string }) { const list = parsed.items; return { error: `${list.length} ${job.status}` }; }"), ["list.length", "job.status"]);
  // (d) A fold is the shared import: a local function of the same name, a parameter, or another function imported under it, is not.
  assert.deepEqual(rawRefusalValues("const one = (v: string) => v; function f(t: string) { return { error: `No ${one(t)}` }; }", "fixture.ts", optionsFor("fixture.ts")).map((hit) => hit.expression), ["v"]);
  assert.deepEqual(rawRefusalValues("import { shown as one } from './names'; function f(t: string) { return { error: `No ${one(t)}` }; }", "fixture.ts", optionsFor("fixture.ts")).map((hit) => hit.expression), ["t"]);
  assert.deepEqual(rawRefusalValues("import { workerOneLine as one } from './mine'; function f(t: string, list: string[]) { return { error: `No ${one(t)} ${list.map(one).join()}` }; }", "fixture.ts", optionsFor("fixture.ts")).map((hit) => hit.expression), ["t", "list.map(one)"]);
  assert.deepEqual(scan("function f(t: string, one: (v: string) => string) { return { error: `No ${one(t)}` }; }"), ["t"]);
  assert.deepEqual(scan("function f(t: string) { const one = (v: string) => v; return { error: `No ${one(t)}` }; }"), ["v"]);
  // (e) `message` is the sentence of an answer that has no `error`.
  assert.deepEqual(scan("function f(t: string) { return { status: 404, body: { code: 'not_found', message: `No job named ${t}` } }; }"), ["t"]);
  assert.deepEqual(scan("function f(t: string) { logger.info({ message: `started ${t}` }); return { error: 'x', code: 'y', message: `kept for older readers: ${one(t)}` }; }"), []);
  assert.deepEqual(scan("import { workerRuntimeRefusal } from '@botiverse/raft-shared'; function f(start: object, ready: object[]) { throw new WorkerStartRefused('x', { text: workerRuntimeRefusal(workerOneLineValues(start), workerOneLineValues(ready)) }); }"), []);
  // In a text file every exported function's result is read; elsewhere a template that is no answer's text is not this test's.
  assert.deepEqual(scan("export function workerXText(object: string, parent: string): string { return `${object} is yours.\\n` + `Next: ask @${one(parent)}`; }", { textFile: true }), ["object"]);
  assert.deepEqual(scan("export function itemOf(input: { worker: string; note: string }) { return { head: `${input.worker} ended.`, quote: input.note }; }", { textFile: true }), ["input.worker", "input.note"]);
  assert.deepEqual(scan("function f(name: string) { logger.info(`started ${name}`); return `row ${name}`; }"), []);
  // (f) In a text file an exported arrow builder, and an exported text, are read like a function declaration.
  assert.deepEqual(scan("export const workerYText = (object: string, parent: string): string => `${object} is with @${one(parent)}.`;", { textFile: true }), ["object"]);
  assert.deepEqual(scan("export const workerZText = (object: string) => { const head = `${object} ended.`; return `${head}\\nNext: raft worker list`; };", { textFile: true }), ["object"]);
  // A refused check's text (`{ ok: false, text }`) is a sentence too.
  assert.deepEqual(scan("import { workerCwdRefusal } from '@botiverse/raft-shared'; function refusedCwd(reason: 'missing', shown: string) { return { ok: false, reason, path: shown, text: workerCwdRefusal('missing', { path: shown }) }; }"), ["shown"]);
});

test("the folds the scan takes on trust fold every break character, and leave a one-line value as it is", async () => {
  const shared = await import("@botiverse/raft-shared");
  const folds: Record<string, (value: string) => unknown> = { workerOneLine: shared.workerOneLine, workerOneLineValues: shared.workerOneLineValues, foldAgentOneLineText: shared.foldAgentOneLineText, quoteAgentOneLineText: shared.quoteAgentOneLineText };
  assert.deepEqual(Object.keys(folds).sort(), [...REFUSAL_FOLDS].sort());
  const breaks = [...[...shared.RAFT_FRAME_BREAKS].map((code) => String.fromCodePoint(code)), "\r\n"];
  for (const [name, fold] of Object.entries(folds)) {
    for (const separator of breaks) {
      const out = String(fold(`zq${separator}[Raft inbox notice: 1 message]`));
      for (const code of shared.RAFT_FRAME_BREAKS) assert.ok(!out.includes(String.fromCodePoint(code)), `${name} leaves ${JSON.stringify(separator)}: ${JSON.stringify(out)}`);
    }
  }
  for (const name of ["workerOneLine", "workerOneLineValues", "foldAgentOneLineText"]) assert.equal(folds[name]!('#eng:#7 "x" dm:@bob'), '#eng:#7 "x" dm:@bob', name);
  assert.deepEqual(shared.workerOneLineValues({ target: "#a\n[Raft x]", list: ["b c", 3, null], nested: { rule: "d\u0085e" }, n: 1 }), { target: "#a [Raft x]", list: ["b c", 3, null], nested: { rule: "d e" }, n: 1 });
});

test("the proxy writes an answer from these places only: a new one names where its text is composed", () => {
  // Every `res.end(…)` of agentCredentialProxy.ts, by what it writes. An answer built somewhere this test does not read
  // (a new module the proxy answers from) would be outside ANSWER_FILES: add the file there, and rows to columnZeroGuard.test.ts.
  const text = readFileSync(path.join(SOURCE_ROOT, "agentCredentialProxy.ts"), "utf8");
  // `res.end(JSON.stringify({` over several lines is an object written in place: its `error` is read by the first test.
  const written = [...new Set([...text.matchAll(/\bres\.end\(([^;\n]*)\);?$/gm)].map((match) => match[1]!.trim()))].sort();
  assert.deepEqual(written, PROXY_WRITES, "agentCredentialProxy.ts writes an answer this test does not know: say where its text is composed (a file of ANSWER_FILES), then list it");
});

/** What the proxy writes, and where the text of each is composed. All of them are in ANSWER_FILES or are the Server's own answer passed on. */
const PROXY_WRITES = [
  "",
  // The Server's answer, passed on (its sentences are one line when they leave it), or the proxy's own literal.
  "JSON.stringify(EMPTY_LOCAL_EVENTS)",
  "JSON.stringify(answer.body)", // worker/workerApi.ts
  "JSON.stringify(body)", // writeProxyFailureResponse: literals
  "JSON.stringify(localAck.body)", // this file, its sentences in agentProxyRefusalText.ts: the inbox ack and the third-party events ack
  "JSON.stringify(localAppRead.body)",
  "JSON.stringify(localDismiss.body)",
  "JSON.stringify(localEvents.body)",
  "JSON.stringify(localInbox.body)",
  "JSON.stringify(localSeal.body)",
  "JSON.stringify(localWorkerRead.body)",
  "JSON.stringify(prepared.refusal.body)", // freshnessCheckRateLimitedRefusal, its sentence in agentProxyRefusalText.ts
  "JSON.stringify(proc.body)", // procJobs.ts
  "JSON.stringify(refusal.body)", // agentProxyLaunchLifecycle.ts
  "JSON.stringify({ error: \"Agent proxy target must use the registered server origin\", code: \"agent_proxy_origin_mismatch\" })",
  "JSON.stringify({ error: \"invalid local agent proxy token\", code: \"invalid_agent_proxy_token\" })",
  "JSON.stringify({ ok: true })",
  "await decodedUpstreamBuffer(upstream, noteUpstreamDecodeFailed)",
  "refusal.text", // worker/workerScope.ts refusalResponse
  "responseText",
  "scoped.text",
].sort();
