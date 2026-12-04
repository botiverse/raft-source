import { parseArgs } from "node:util";
import { closeDatabase, initDatabase } from "../src/db/index";
import { summarizePaidLifecycleDiagnostics } from "../src/services/paidLifecycleDiagnostics";

// Run with an authorized database environment; never accepts credentials in
// arguments or prints identifiers, addresses, connection strings or raw errors.
let initialized = false;
try {
  const { values } = parseArgs({ options: {
    since: { type: "string" }, limit: { type: "string", default: "25" },
    "read-provider": { type: "boolean", default: false },
  } });
  if (!values.since || !process.env.DATABASE_URL) throw new Error("missing input");
  // PGlite initialization runs migrations; a read-only operator entry point
  // must never select that path, even accidentally.
  const protocol = new URL(process.env.DATABASE_URL).protocol;
  if (!["postgres:", "postgresql:"].includes(protocol)) throw new Error("invalid database protocol");
  await initDatabase(process.env.DATABASE_URL, undefined, { log: () => {} });
  initialized = true;
  const result = await summarizePaidLifecycleDiagnostics({
    since: new Date(values.since), limit: Number(values.limit), readProvider: values["read-provider"],
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.pendingSelectionComplete || !result.recordedChanges.complete
    || result.disappearedBetweenReads || Object.keys(result.propertyComparison.errors).length
    || (result.propertyComparison.requested && !result.propertyComparison.complete)) process.exitCode = 2;
} catch {
  console.error(JSON.stringify({ complete: false, error: "PAID_DIAGNOSTIC_FAILED", writes: 0, sends: 0 }));
  process.exitCode = 1;
} finally {
  if (initialized) await closeDatabase();
}
