import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";
import { assertBoundedLockTimeout } from "../test/migrationLockTimeout";

// server_members.rail_places / rail_places_version (task #415): catalog-only column adds on a hot
// table under a 2 s lock wait, and the sidebar order's change_log trigger (0455) recreated with
// every column it watched plus the two new ones (the API test checks it fires).
const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

function statements(sqlText: string): string[] {
  return sqlText
    .split("--> statement-breakpoint")
    .map((statement) => statement.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

async function migration(suffix: string): Promise<string[]> {
  const entries = (JSON.parse(await readFile(path.join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as { entries: Array<{ tag: string }> }).entries;
  const entry = entries.find((candidate) => candidate.tag.endsWith(suffix));
  assert.ok(entry, `${suffix} is in the journal`);
  return statements(await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"));
}

const watched = (trigger: string) => [...trigger.matchAll(/OLD\.(\w+)/g)].map((match) => match[1]);

test("a bounded lock wait, the two columns, and the sidebar trigger watching what it did plus them", async () => {
  const steps = await migration("_member_rail_places");
  assertBoundedLockTimeout(steps[0], "rail places", { maxMs: 2_000 });
  assert.equal(steps[2], `ALTER TABLE "server_members" ADD COLUMN "rail_places" json;`);
  assert.equal(steps[3], `ALTER TABLE "server_members" ADD COLUMN "rail_places_version" integer DEFAULT 0 NOT NULL;`);
  assert.equal(steps[4], "DROP TRIGGER IF EXISTS change_log_server_members_sidebar ON public.server_members;");

  const before = (await migration("_change_log_machines_sidebar")).find((step) => step.startsWith("CREATE TRIGGER change_log_server_members_sidebar"));
  assert.ok(before);
  const after = steps[5]!;
  assert.match(after, /^CREATE TRIGGER change_log_server_members_sidebar AFTER UPDATE ON public\.server_members/);
  assert.match(after, /EXECUTE FUNCTION public\.change_log_sidebar_order_fn\(\);$/);
  assert.deepEqual(watched(after), [...watched(before), "rail_places", "rail_places_version"]);
  assert.equal(steps.length, 6);
});

// server_members.mobile_rail_places / mobile_rail_places_version (#proj-mobile:#329): the same shape
// for the phone-and-tablet list, and the trigger recreated with what the rail places one watched
// plus the two new columns.
test("the phone-and-tablet list: a bounded lock wait, the two columns, and the sidebar trigger watching what it did plus them", async () => {
  const steps = await migration("_member_mobile_rail_places");
  assertBoundedLockTimeout(steps[0], "mobile rail places", { maxMs: 2_000 });
  assert.equal(steps[2], `ALTER TABLE "server_members" ADD COLUMN "mobile_rail_places" json;`);
  assert.equal(steps[3], `ALTER TABLE "server_members" ADD COLUMN "mobile_rail_places_version" integer DEFAULT 0 NOT NULL;`);
  assert.equal(steps[4], "DROP TRIGGER IF EXISTS change_log_server_members_sidebar ON public.server_members;");

  const before = (await migration("_member_rail_places")).find((step) => step.startsWith("CREATE TRIGGER change_log_server_members_sidebar"));
  assert.ok(before);
  const after = steps[5]!;
  assert.match(after, /^CREATE TRIGGER change_log_server_members_sidebar AFTER UPDATE ON public\.server_members/);
  assert.match(after, /EXECUTE FUNCTION public\.change_log_sidebar_order_fn\(\);$/);
  assert.deepEqual(watched(after), [...watched(before), "mobile_rail_places", "mobile_rail_places_version"]);
  assert.equal(steps.length, 6);
});
