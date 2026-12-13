/**
 * Print the message search statement the server actually builds, for EXPLAIN.
 *
 * Runs the real searchMessagesForUser / searchMessagesForAgent against a
 * database (visibility, flag, breadth probes and walk frontiers all execute,
 * as on the server), and captures each candidate statement
 * (buildMessageSearchStatement's output) instead of running it. Each one is
 * written with its parameters inlined, ready for
 * `EXPLAIN (ANALYZE, BUFFERS) <file>`, plus the parameterized SQL and params
 * as JSON. Nothing is written to the database; point it at a read replica or
 * a read-only role (PGOPTIONS defaults to default_transaction_read_only=on).
 *
 * Run (from the repo root):
 *   DATABASE_URL=postgres://... node --import @oxc-node/core/register \
 *     packages/server/scripts/perf/messageSearchStatement.ts \
 *     --server <serverId> --user <userId> --query "the" [--out <dir>]
 *
 * Options:
 *   --server <id>            the searched server (required)
 *   --user <id> | --agent <id>  the viewer (one is required)
 *   --query <text>           the search text
 *   --sort recent|relevance  default recent
 *   --limit <n>              default 20
 *   --cursor <cursor>        continue a timeline walk (a page's nextCursor)
 *   --channel <id>           channel filter
 *   --history-cutoff <iso>   a Free plan's history cutoff (default none)
 *   --joint-walk on|off      force search_joint_conversation_walk_v0 (default: the flag's value)
 *   --execute                also run each candidate statement (default: capture only;
 *                            an unexecuted strict statement returns no rows, so a
 *                            multi-word query may also build its any-word statement)
 *   --out <dir>              write statement-<n>.sql / .json there (default: SQL to stdout)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { closeDatabase, executeSearchSql, initDatabase } from "../../src/db/index";
import {
  __setSearchServiceDepsForTests,
  parseMessageSearchWalkCursor,
  searchMessagesForAgent,
  searchMessagesForUser,
} from "../../src/services/searchService";

/** `$n` placeholders replaced by SQL literals of their parameters. */
export function inlineSqlParams(query: { sql: string; params: unknown[] }): string {
  return query.sql.replace(/\$(\d+)\b/g, (_match, index: string) => {
    const value = query.params[Number(index) - 1];
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    const text = value instanceof Date ? value.toISOString() : typeof value === "string" ? value : JSON.stringify(value);
    return `'${text.replace(/'/g, "''")}'`;
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      server: { type: "string" },
      user: { type: "string" },
      agent: { type: "string" },
      query: { type: "string", default: "" },
      sort: { type: "string", default: "recent" },
      limit: { type: "string", default: "20" },
      cursor: { type: "string" },
      channel: { type: "string" },
      "history-cutoff": { type: "string" },
      "joint-walk": { type: "string" },
      execute: { type: "boolean", default: false },
      out: { type: "string" },
    },
  });
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!values.server || Boolean(values.user) === Boolean(values.agent)) {
    throw new Error("--server and exactly one of --user / --agent are required");
  }
  if (values.sort !== "recent" && values.sort !== "relevance") throw new Error("--sort is recent or relevance");
  if (values["joint-walk"] && values["joint-walk"] !== "on" && values["joint-walk"] !== "off") throw new Error("--joint-walk is on or off");
  const cursor = values.cursor ? parseMessageSearchWalkCursor(values.cursor) : undefined;
  if (values.cursor && !cursor) throw new Error("--cursor is not a search cursor");

  process.env.PGOPTIONS ??= "-c default_transaction_read_only=on";
  await initDatabase(databaseUrl, process.env.SEARCH_DATABASE_URL?.trim() || undefined, { log: (...args) => console.error(...args) });
  const dialect = new PgDialect();
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  __setSearchServiceDepsForTests({
    ...(values["joint-walk"] ? { isJointConversationWalkEnabled: async () => values["joint-walk"] === "on" } : {}),
    executeSearchSql: (async (statement: SQL, options?: { signal?: AbortSignal }) => {
      const query = dialect.sqlToQuery(statement);
      if (!query.sql.includes("search_candidates AS")) return executeSearchSql(statement, options);
      captured.push(query);
      return values.execute ? executeSearchSql(statement, options) : { rows: [] };
    }) as typeof executeSearchSql,
  });
  try {
    const common = {
      serverId: values.server,
      query: values.query ?? "",
      sort: values.sort,
      limit: Number(values.limit),
      historyCutoff: values["history-cutoff"] ? new Date(values["history-cutoff"]) : undefined,
      ...(values.channel ? { channelId: values.channel } : {}),
      ...(cursor ? { cursor } : {}),
    } as const;
    const page = values.user
      ? await searchMessagesForUser({ ...common, userId: values.user })
      : await searchMessagesForAgent({ ...common, agentId: values.agent! });
    if (captured.length === 0) console.error("No candidate statement was built (empty query and no filter?).");
    captured.forEach((query, index) => {
      const inlined = `${inlineSqlParams(query).trim()}\n`;
      if (values.out) {
        mkdirSync(values.out, { recursive: true });
        const base = path.join(values.out, `statement-${index + 1}`);
        writeFileSync(`${base}.sql`, inlined);
        writeFileSync(`${base}.json`, `${JSON.stringify(query, null, 2)}\n`);
        console.error(`wrote ${base}.sql (${query.params.length} params inlined) and ${base}.json`);
      } else {
        process.stdout.write(`-- statement ${index + 1} of ${captured.length}\n${inlined};\n`);
      }
    });
    if (values.execute) console.error(`page: ${page.results.length} results, hasMore ${page.hasMore}${page.incomplete ? ", incomplete" : ""}`);
  } finally {
    await closeDatabase();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
