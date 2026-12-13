import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { __testRisingWaveInbox, getActivityUnreadTotalsBatch, getInboxItems } from "./channelService";
import { installRisingWaveReadReferences, uninstallRisingWaveReadReferences } from "../test/risingWaveReadReference";
import { __testUnifiedChainTransition } from "../db/risingwave";

// Until 077's parent condition serves everywhere, the serving views still carry
// threads below a parent the receiver can no longer see. The Activity read checks
// those parents in Postgres after the RW read and, if any fail, reads again with
// them excluded in SQL; the unread totals take their unread back out.

beforeEach(() => {
  uninstallRisingWaveReadReferences();
  __testUnifiedChainTransition.reset();
});

afterEach(() => {
  __testRisingWaveInbox.reset();
  installRisingWaveReadReferences();
});

type Call = { text: string; values: unknown[] };

function emptyServingPage(threadParentChannelIds: string[] | null) {
  return {
    kind: null,
    totalCount: 0,
    totalUnreadCount: 0,
    activeUnreadCount: 0,
    groupChannelIds: [],
    groupChannelNames: [],
    groupChannelTypes: [],
    groupCounts: [],
    groupLastActivityAts: [],
    threadParentChannelIds,
  };
}

async function fixture(seed: any) {
  const owner = await seed.human();
  const user = await seed.human();
  const server = await seed.server({ owner, members: [user] });
  const publicParent = await seed.channel({ server, members: [owner], name: "public-parent" });
  const privateMember = await seed.channel({ server, members: [owner, user], name: "private-member", visibility: "private" });
  const privateLeft = await seed.channel({ server, members: [owner], name: "private-left", visibility: "private" });
  const archived = await seed.channel({ server, members: [owner, user], name: "archived", archivedAt: new Date() });
  return { user, server, publicParent, privateMember, privateLeft, archived };
}

test("Activity: threads below an archived or no-longer-member private parent are excluded in a second read", async ({ seed }) => {
  const f = await fixture(seed);
  const missing = "00000000-0000-4000-8000-0000000000aa";
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [emptyServingPage(calls.length === 1
            ? [f.publicParent.id, f.privateMember.id, f.privateLeft.id, f.archived.id, missing]
            : null)],
        },
      };
    }) as never,
  });

  await getInboxItems(f.server.id, f.user.id, { filter: "all" });

  assert.equal(calls.length, 2, "one read to learn the parents, one with the invisible ones excluded");
  assert.equal(calls[0].values.length, 7);
  assert.doesNotMatch(calls[0].text, /\$8/);
  assert.deepEqual(
    [...(calls[1].values[7] as string[])].sort(),
    [f.privateLeft.id, f.archived.id, missing].sort(),
    "visible parents (public, private with membership) stay; archived, left and unknown parents are excluded",
  );
  // The exclusion applies to the rows, groups and totals (filtered) and to the active totals.
  assert.equal(calls[1].text.match(/i\.parent_channel_id = ANY\(\$8::varchar\[\]\)/g)?.length, 2);
});

test("Activity: no second read when every thread parent is visible", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return { result: { rows: [emptyServingPage([f.publicParent.id, f.privateMember.id])] } };
    }) as never,
  });

  await getInboxItems(f.server.id, f.user.id, { filter: "unread" });
  await getInboxItems(f.server.id, f.user.id, { filter: "mentions" });

  assert.equal(calls.length, 2, "one RW read per request");
});

test("Activity totals: unread of threads below an invisible parent is taken out of the badge", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { serverId: f.server.id, parentChannelId: null, unreadCount: 20 },
            { serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 3 },
            { serverId: f.server.id, parentChannelId: f.privateMember.id, unreadCount: 4 },
            { serverId: f.server.id, parentChannelId: f.privateLeft.id, unreadCount: 5 },
            { serverId: f.server.id, parentChannelId: f.archived.id, unreadCount: 6 },
          ],
        },
      };
    }) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);

  assert.equal(calls.length, 1, "the per-parent unread comes in the same round trip");
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 9, activeUnreadCount: 9 });
});

test("Activity totals: a badge with only visible thread parents is unchanged", async ({ seed }) => {
  const f = await fixture(seed);
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async () => ({
      result: {
        rows: [
          { serverId: f.server.id, parentChannelId: null, unreadCount: 7 },
          { serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 3 },
        ],
      },
    })) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 7, activeUnreadCount: 7 });
});

test("Activity totals: readSeq per server comes from the same statement as the totals (badge contract §2)", async ({ seed }) => {
  const f = await fixture(seed);
  const other = await seed.server({ owner: f.user });
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null },
            { arm: "total", serverId: other.id, parentChannelId: null, unreadCount: 1, readSeq: null },
            { arm: "parent", serverId: f.server.id, parentChannelId: f.publicParent.id, unreadCount: 2, readSeq: null },
            // bigint arrives as a decimal string from pg
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "41" },
          ],
        },
      };
    }) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }, { serverId: other.id }], f.user.id, { withReadSeq: true });

  assert.equal(calls.length, 1, "readSeq rides the totals round trip");
  assert.match(calls[0].text, /MAX\(c\.last_applied_authority_seq\)/);
  assert.match(calls[0].text, /FROM rw_user_channel_read_cursors_v2 c\s+JOIN rw_channels ch ON ch\.id = c\.channel_id/);
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 41 }, "the read_seq row is not a total");
  assert.deepEqual(totals.get(other.id), { totalUnreadCount: 1, activeUnreadCount: 1, readSeq: 0 }, "no cursor row: readSeq 0");
});

test("Activity totals: without withReadSeq (the server-list summary) the statement has no readSeq arm", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return { result: { rows: [{ arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null }] } };
    }) as never,
  });

  const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id);

  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].text, /rw_user_channel_read_cursors_v2/, "the summary does not pay the per-cursor-row arm");
  assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4 }, "no readSeq field without the option");
});

test("Activity totals: with a trigger, the same statement reads whether its snapshot counts the message (badge)", async ({ seed }) => {
  const f = await fixture(seed);
  const other = await seed.server({ owner: f.user });
  const target = f.privateMember.id;
  const calls: Call[] = [];
  let triggerRows: Array<Record<string, unknown>> = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null },
            { arm: "total", serverId: other.id, parentChannelId: null, unreadCount: 1, readSeq: null },
            { arm: "read_seq", serverId: f.server.id, parentChannelId: null, unreadCount: null, readSeq: "41" },
            ...triggerRows,
          ],
        },
      };
    }) as never,
  });
  const read = () => getActivityUnreadTotalsBatch([{ serverId: f.server.id }, { serverId: other.id }], f.user.id, {
    withReadSeq: true,
    trigger: { serverId: f.server.id, targetId: target, seq: 100 },
  });

  triggerRows = [
    { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "99" },
    { arm: "trigger_row", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "95" },
  ];
  const behind = await read();
  assert.equal(calls.length, 1, "one statement: the trigger rides the totals round trip");
  assert.match(calls[0].text, /'trigger_latest' AS "arm"[\s\S]*FROM rw_target_latest_v4 tl\s+WHERE tl\.target_id = \$3/);
  assert.match(calls[0].text, /'trigger_row' AS "arm"[\s\S]*AND i\.server_id = \$4\s+AND COALESCE\(i\.thread_channel_id, i\.channel_id\) = \$3\s+AND \(i\.kind IN/);
  assert.deepEqual(calls[0].values.slice(2), [target, f.server.id]);
  assert.deepEqual(behind.get(f.server.id), { totalUnreadCount: 4, activeUnreadCount: 4, readSeq: 41, trigger: { targetLatestSeq: 99, rowLastReadSeq: 95, rowExcluded: false } }, "trigger rows are neither totals nor readSeq");
  assert.deepEqual(behind.get(other.id), { totalUnreadCount: 1, activeUnreadCount: 1, readSeq: 0 }, "only the trigger's server reports it");

  triggerRows = [];
  const nothing = await read();
  assert.deepEqual(nothing.get(f.server.id)?.trigger, { targetLatestSeq: null, rowLastReadSeq: null, rowExcluded: false }, "no chain row, no Activity row");

  calls.length = 0;
  await getActivityUnreadTotalsBatch([{ serverId: other.id }], f.user.id, { withReadSeq: true, trigger: { serverId: f.server.id, targetId: target, seq: 100 } });
  assert.doesNotMatch(calls[0].text, /trigger_latest/, "a trigger on a server not asked for is not read");
  assert.deepEqual(calls[0].values.length, 2);
});

test("Activity totals: a trigger on a mention-only row, or below a parent the receiver cannot see, is excluded, not unknown", async ({ seed }) => {
  const f = await fixture(seed);
  const calls: Call[] = [];
  let triggerRows: Array<Record<string, unknown>> = [];
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return {
        result: {
          rows: [
            { arm: "total", serverId: f.server.id, parentChannelId: null, unreadCount: 4, readSeq: null, mentionOnly: null },
            { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "99", mentionOnly: null },
            ...triggerRows,
          ],
        },
      };
    }) as never,
  });
  const read = (targetId: string) => getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.user.id, {
    withReadSeq: true,
    trigger: { serverId: f.server.id, targetId, seq: 100 },
  });
  const row = (fields: { parentChannelId?: string | null; mentionOnly: boolean; readSeq?: string }) => ({
    arm: "trigger_row", serverId: null, unreadCount: null, parentChannelId: fields.parentChannelId ?? null, readSeq: fields.readSeq ?? "50", mentionOnly: fields.mentionOnly,
  });

  // An @mention in a public channel the receiver is not in: the row exists, mention-only.
  triggerRows = [row({ mentionOnly: true })];
  const mentionOnly = await read(f.publicParent.id);
  assert.doesNotMatch(calls[0].text, /'trigger_row'[\s\S]*NOT i\.mention_only[\s\S]*$/, "the trigger arm returns mention-only rows");
  assert.match(calls[0].text, /i\.mention_only AS "mentionOnly"/);
  assert.equal((calls[0].text.match(/AS "mentionOnly"/g) ?? []).length, 5, "every arm has the column (one shape)");
  assert.deepEqual(mentionOnly.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true });
  assert.equal(mentionOnly.get(f.server.id)?.totalUnreadCount, 4, "the totals are untouched");

  // A thread below a private channel the receiver left: the totals would take it back out.
  const thread = "00000000-0000-4000-8000-0000000000b1";
  triggerRows = [row({ parentChannelId: f.privateLeft.id, mentionOnly: false })];
  const hidden = await read(thread);
  assert.deepEqual(hidden.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: null, rowExcluded: true }, "checked even with no parent row (no unread yet)");

  // Below a parent the receiver is in: counted as usual.
  triggerRows = [row({ parentChannelId: f.privateMember.id, mentionOnly: false })];
  const visible = await read(thread);
  assert.deepEqual(visible.get(f.server.id)?.trigger, { targetLatestSeq: 99, rowLastReadSeq: 50, rowExcluded: false });

  // Below an archived parent: hidden too.
  triggerRows = [row({ parentChannelId: f.archived.id, mentionOnly: false })];
  assert.equal((await read(thread)).get(f.server.id)?.trigger?.rowExcluded, true);
});
