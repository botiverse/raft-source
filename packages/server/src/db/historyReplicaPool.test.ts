import { describe, expect, it } from "vitest";
import { createHistoryReplicaPool } from "./historyReplicaPool";

const config = {
  DEPLOYMENT_ENV: "staging", R5_CHANNEL_HISTORY_ENABLED: "1",
  R5_CHANNEL_HISTORY_MAX_CONNECTIONS: "2",
  DATABASE_URL: "postgres://primary-pooler.example/db",
  DATABASE_URL_READ_REPLICA: "postgres://search.example/db",
  DATABASE_URL_GENERAL_READ_REPLICA: "postgres://general.example/db",
};

describe("channel history replica configuration", () => {
  it("creates a lazy pool only for an explicitly budgeted staging replica", async () => {
    const pool = createHistoryReplicaPool(config);
    expect(pool).not.toBeNull();
    await pool?.close();
    for (const override of [
      { DEPLOYMENT_ENV: "production" }, { R5_CHANNEL_HISTORY_ENABLED: undefined },
      { R5_CHANNEL_HISTORY_MAX_CONNECTIONS: undefined }, { R5_CHANNEL_HISTORY_MAX_CONNECTIONS: "0" },
      { DATABASE_URL_GENERAL_READ_REPLICA: "postgres://primary.example/other" },
      { DATABASE_URL_GENERAL_READ_REPLICA: "postgres://search-pooler.example/db" },
    ]) expect(createHistoryReplicaPool({ ...config, ...override })).toBeNull();
  });
});
