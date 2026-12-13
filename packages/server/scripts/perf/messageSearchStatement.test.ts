import assert from "node:assert/strict";
import { inlineSqlParams } from "./messageSearchStatement";

test("inlineSqlParams writes each parameter as its SQL literal, $10 not read as $1", () => {
  const params: unknown[] = ["it's", 21, null, new Date("2026-11-26T00:00:00.000Z"), true, "{a,b}", 6, 7, 8, "ten"];
  assert.equal(
    inlineSqlParams({ sql: "SELECT $1, $2, $3, $4, $5, $6::uuid[], $10", params }),
    "SELECT 'it''s', 21, NULL, '2026-11-26T00:00:00.000Z', TRUE, '{a,b}'::uuid[], 'ten'",
  );
});
