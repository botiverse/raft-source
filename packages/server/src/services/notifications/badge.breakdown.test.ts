import assert from "node:assert/strict";
import type { DatabaseExecutor } from "../../db/index";

// The default loader's two reads, stubbed: RisingWave totals and Postgres object rows.
const reads = vi.hoisted(() => ({
  totals: new Map<string, { totalUnreadCount: number; readSeq?: number; trigger?: { targetLatestSeq: number | null; rowLastReadSeq: number | null; rowExcluded: boolean } }>(),
  objects: (async () => new Map<string, number>()) as () => Promise<Map<string, number>>,
}));
vi.mock("../channelService", () => ({
  getActivityUnreadTotalsBatch: async () => reads.totals,
}));
vi.mock("../objectActivity", () => ({
  objectActivityUnreadBatch: () => reads.objects(),
}));

const { __resetNotificationBadgesForTests, badgeBreakdownAttrs, badgeTraceAttrs, alertBadge, loadNotificationBadges } = await import("./badge");
type BadgeLoadDetail = import("./badge").BadgeLoadDetail;

const USER = "user-1";
/** A membership read answering the given servers (the loader's only Postgres query here). */
function membershipExecutor(serverIds: string[]): DatabaseExecutor {
  const rows = serverIds.map((serverId) => ({ userId: USER, serverId }));
  return { select: () => ({ from: () => ({ where: async () => rows }) }) } as unknown as DatabaseExecutor;
}

async function load(serverIds: string[], trigger?: { serverId: string; targetId: string; seq: number; unread: number }) {
  let detail: BadgeLoadDetail = {};
  const badges = await loadNotificationBadges([USER], membershipExecutor(serverIds), (_u, _b, d) => { detail = d; }, trigger ? { triggers: new Map([[USER, trigger]]) } : {});
  return { badge: badges.get(USER), detail };
}

beforeEach(() => {
  __resetNotificationBadgesForTests();
  reads.totals = new Map();
  reads.objects = async () => new Map();
});

describe("badge breakdown (telemetry only)", () => {
  test("a rejected object read still counts 0 but is traced as failed with its error class only", async () => {
    reads.totals = new Map([["srv-a", { totalUnreadCount: 3, readSeq: 7 }]]);
    reads.objects = async () => {
      const err = new Error("relation secret_table: user content here");
      err.name = "PostgresError";
      throw err;
    };
    const { badge, detail } = await load(["srv-a"]);
    assert.equal(badge?.total, 3, "the count is unchanged: the failed term is 0");
    assert.equal(detail.breakdown?.objectStatus, "failed");
    assert.equal(detail.breakdown?.objectErrorClass, "PostgresError");
    const attrs = badgeBreakdownAttrs("reconcile", detail.breakdown);
    assert.equal(attrs.badge_path, "reconcile");
    assert.equal(attrs.badge_object_status, "failed");
    assert.equal(attrs.badge_object_error_class, "PostgresError");
    assert.equal(attrs.badge_object_total, 0);
    assert.equal(attrs.badge_by_server, "#0=3(3+0)@7");
    assert.ok(!JSON.stringify(attrs).includes("secret_table"), "no error message in the trace");
  });

  test("a successful object read is ok_nonzero or ok_zero, and the sum is the same as before", async () => {
    reads.totals = new Map([["srv-a", { totalUnreadCount: 2, readSeq: 5 }], ["srv-b", { totalUnreadCount: 0, readSeq: 0 }]]);
    reads.objects = async () => new Map([["srv-b", 1]]);
    const nonzero = await load(["srv-a", "srv-b"]);
    assert.equal(nonzero.badge?.total, 3);
    assert.equal(nonzero.detail.breakdown?.objectStatus, "ok_nonzero");
    assert.equal(badgeBreakdownAttrs("reconcile", nonzero.detail.breakdown).badge_by_server, "#0=2(2+0)@5,#1=1(0+1)@0");
    assert.equal(badgeBreakdownAttrs("reconcile", nonzero.detail.breakdown).badge_object_error_class, undefined);

    reads.objects = async () => new Map();
    const zero = await load(["srv-a", "srv-b"]);
    assert.equal(zero.badge?.total, 2);
    assert.equal(zero.detail.breakdown?.objectStatus, "ok_zero");
  });

  test("the alert path carries the same names plus the trigger conversation's seqs", async () => {
    reads.totals = new Map([["srv-a", { totalUnreadCount: 4, readSeq: 9, trigger: { targetLatestSeq: 41, rowLastReadSeq: 38, rowExcluded: false } }]]);
    const { badge, detail } = await load(["srv-a"], { serverId: "srv-a", targetId: "ch-1", seq: 42, unread: 1 });
    assert.equal(badge?.total, 5, "trigger added as before");
    const attrs = badgeTraceAttrs("alert", badge?.total, alertBadge(badge?.total), undefined, badge, detail);
    assert.equal(attrs.badge_path, "alert");
    assert.equal(attrs.badge_by_server, "#0=5(4+0)@9");
    assert.equal(attrs.badge_object_status, "ok_zero");
    assert.equal(attrs.badge_trigger_seq, 42);
    assert.equal(attrs.badge_trigger_latest_seq, 41);
    assert.equal(attrs.badge_trigger_row_read_seq, 38);
    assert.equal(attrs.badge_trigger_read_seq, 9);
    assert.equal(badgeTraceAttrs("sync", 5, 5, undefined, badge, detail).badge_path, undefined, "only alerts carry the breakdown");
  });
});
