/**
 * Required-Test Admission evidence (docs/sops/ci-check-maintenance.md)
 *
 * - Test/check: packages/web muted-text debt ratchet
 *   (scripts/check-muted-text-debt.ts, chained into `lint`)
 * - Adjudicated decision: raft-ui 0.103.0 upgrade: `raft-ui/no-muted-text` is
 *   off in `.oxlintrc.json`; the hand-written muted colours, escapes and slot
 *   casts that predate it are a list that can only shrink.
 * - RED proof (minimal production mutation): add
 *   `<p className="text-foreground-muted">x</p>` to src/App.tsx → "src/App.tsx:
 *   N colours, baseline N-1"; restored file → OK.
 */
import assert from "node:assert/strict";
import {
  colourCounts,
  countMarkers,
  countSlotCasts,
  findGrowth,
  findStale,
  serializeBaseline,
} from "../scripts/check-muted-text-debt";

test("a cast on an explanation slot's children counts", () => {
  const source = `const a = (
  <>
    <FieldDescription>{label as never}</FieldDescription>
    <BannerDescription>{(children as any)}</BannerDescription>
    <FormSection title="t" description={note as never} />
    <Text.Sans variant="muted">{line as never}</Text.Sans>
    <p>{other as never}</p>
    <Text.Sans variant="note">{line as never}</Text.Sans>
  </>
);`;
  assert.equal(countSlotCasts("src/A.tsx", source), 4);
});

test("a double assertion through unknown and a type-check suppression on a slot count", () => {
  const source = `const a = (
  <>
    <FieldDescription>{label as unknown as HelperText}</FieldDescription>
    <BannerDescription>
      {/* @ts-expect-error a string */}
      {"text"}
    </BannerDescription>
    <FormSection
      title="t"
      // @ts-ignore a string
      description={"x"}
    />
    <p>{other as unknown as string}</p>
    <FieldDescription>{value as unknown}</FieldDescription>
  </>
);`;
  assert.equal(countSlotCasts("src/A.tsx", source), 3);
});

test("a lint directive that turns no-muted-text off counts as a marker; one for another rule or in a string doesn't", () => {
  const source = `// oxlint-disable-next-line raft-ui/no-muted-text -- grey
const a = <p className="text-foreground-muted">x</p>;
/* eslint-disable */
// oxlint-disable-next-line no-console -- debug
const b = "oxlint-disable-next-line raft-ui/no-muted-text";
const c = <FieldDescription>{"@ts-ignore is just text" as never}</FieldDescription>;`;
  assert.equal(countMarkers("src/A.tsx", source), 2);
  assert.equal(countSlotCasts("src/A.tsx", source), 1);
});

test("only a raft-ui: muted comment is a marker, not the words in a string", () => {
  const source = `// raft-ui: muted a meta line under a title
const a = "raft-ui: muted";
{/* raft-ui: muted ok */}
`;
  assert.equal(countMarkers("src/A.tsx", source), 2);
});

test("growth fails per kind, a lower count is stale", () => {
  const baseline = { "src/A.tsx": { colours: 2, markers: 1 } };
  assert.equal(findGrowth({ "src/A.tsx": { colours: 2, markers: 1 } }, baseline).length, 0);
  assert.equal(findGrowth({ "src/A.tsx": { colours: 3 } }, baseline).length, 1);
  assert.equal(findGrowth({ "src/B.tsx": { casts: 1 } }, baseline).length, 1);
  assert.deepEqual(findStale({ "src/A.tsx": { colours: 1, markers: 1 } }, baseline), [
    "src/A.tsx: colours down to 1 from 2; lower the baseline (--write).",
  ]);
});

test("the rule's report is counted per file, and anything else in it fails", () => {
  const report = (diagnostics: unknown[]) => JSON.stringify({ diagnostics, number_of_files: 3 });
  assert.deepEqual(
    colourCounts(report([
      { code: "raft-ui(no-muted-text)", filename: "src/A.tsx" },
      { code: "raft-ui(no-muted-text)", filename: "./src/A.tsx" },
    ])),
    { "src/A.tsx": 2 },
  );
  assert.throws(() => colourCounts(report([{ code: "eslint(no-debugger)", filename: "src/A.tsx" }])));
  assert.throws(() => colourCounts("not json"));
});

test("the baseline is written sorted, without zero counts", () => {
  assert.equal(
    serializeBaseline({ "src/B.tsx": { casts: 1 }, "src/A.tsx": { colours: 2, markers: 0 } }),
    `${JSON.stringify({ "src/A.tsx": { colours: 2 }, "src/B.tsx": { casts: 1 } }, null, 2)}\n`,
  );
});
