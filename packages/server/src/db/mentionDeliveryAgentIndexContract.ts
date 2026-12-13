// The closed-server purge scopes mention_delivery_occurrences by the server's
// agents (closedServerPurgeRowScope: agent_id IN (SELECT id FROM agents WHERE
// server_id = $1)). No full index led with agent_id: the only one is the
// partial idx_mention_delivery_occurrences_agent_payload_open (open rows with a
// payload, ~5%), so the count read all of (message_id, agent_id) once per
// agent and timed out (task #55: 9 of 143 servers, ~11 s for 3 agents).
// db:create-mention-delivery-agent-index builds it after the migrations.
// Shared by the script, the post-migration index catalog and the tests, so the
// three cannot drift.

/** The purge's row scope by agent; the partial agent-open index stays for recovery. */
export const MENTION_DELIVERY_AGENT_INDEX = {
  name: "idx_mention_delivery_occurrences_agent",
  table: "mention_delivery_occurrences",
  unique: false,
  columns: ["agent_id"],
  predicate: null,
  createSql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_mention_delivery_occurrences_agent"
    ON "mention_delivery_occurrences" USING btree ("agent_id")`,
} as const;
