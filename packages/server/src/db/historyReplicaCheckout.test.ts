import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { instrumentPool } from "./index";
import { runWithHistoryTransaction, type DatabaseTransaction } from "./ambientTransaction";

describe("primary pool checkout in channel-history scope", () => {
  it("blocks pool.query and pool.connect, including callbacks, before the driver checks out a client", async () => {
    const pool = new pg.Pool();
    const checkout = vi.spyOn(pool, "connect");
    instrumentPool("primary", pool);
    await runWithHistoryTransaction({} as DatabaseTransaction, async () => {
      for (const attempt of [
        () => pool.connect(), () => pool.connect(() => {}),
        () => pool.query("select 1"), () => pool.query("select 1", () => {}),
      ]) expect(attempt).toThrow("Channel history cannot use primary");
      expect(checkout).not.toHaveBeenCalled();
    });
    await pool.end();
  });
});
