import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactSettled } from "@botiverse/raft-shared";

import type { ArtifactDashboardItem } from "../src/apps/artifacts/artifactDashboardItems";
import type { ArtifactNews } from "../src/apps/artifacts/artifactNews";
import {
  ADAPTIVE_WEEK_SPLIT_THRESHOLD,
  buildArtifactHomeGroups,
  isArtifactDimmed,
  isArtifactVisibleForStatus,
} from "../src/apps/artifacts/artifactHomeDateGroups";
import type { ArtifactDateGroupLabels } from "../src/apps/artifacts/artifactHomeDateGroups";

const REMY = { type: "agent" as const, id: "a1", name: "remy", displayName: "Remy", avatarUrl: null };
const SETTLED: ArtifactSettled = { by: REMY, at: "2026-11-18T10:00:00.000Z", version: 2 };
const LABELS: ArtifactDateGroupLabels = {
  today: "Today",
  yesterday: "Yesterday",
  thisWeek: "This week",
  lastWeek: "Last week",
  earlier: "Earlier",
};

// Wednesday Nov 18, 2026 15:00 UTC.
// In UTC:
// - This week (Mon-Wed): Nov 16, Nov 17 (Yesterday), Nov 18 (Today)
// - Last week (Mon-Sun): Nov 9 .. Nov 15
// - Earlier: <= Nov 8
const NOW_WED_UTC = Date.parse("2026-11-18T15:00:00.000Z");

const EMPTY_NEWS: ArtifactNews = { mentioned: false, newerVersion: false, newComments: 0 };

function makeItem(
  id: string,
  updatedAt: string,
  options: {
    openedAt?: string | null;
    settled?: ArtifactSettled | null | undefined;
    hasSettledField?: boolean;
    news?: Partial<ArtifactNews>;
  } = {},
): ArtifactDashboardItem {
  const baseCard: ArtifactCard = {
    id: asArtifactId(id),
    url: `https://app.raft.build/artifacts/${id}`,
    title: id,
    description: null,
    kind: "markdown",
    facts: { sizeBytes: 1, fileCount: 1 },
    preview: { kind: "none" },
    version: 2,
    pinned: false,
    latestVersion: 2,
    author: REMY,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt,
    commentCount: 0,
    home: { kind: "server" },
    settled: options.settled ?? null,
    reopened: null,
  };
  if (options.hasSettledField === false) {
    delete (baseCard as { settled?: ArtifactSettled | null }).settled;
    delete (baseCard as { reopened?: unknown }).reopened;
  }
  return {
    card: baseCard,
    openedAt: options.openedAt ?? null,
    news: { ...EMPTY_NEWS, ...options.news },
  };
}

describe("artifactHomeDateGroups", () => {
  it("groups Grid view by Monday-based calendar weeks when each week has < 8 items", () => {
    const items = [
      makeItem("wed-today", "2026-11-18T12:00:00.000Z"),
      makeItem("tue-yesterday", "2026-11-17T12:00:00.000Z"),
      makeItem("mon-this-week", "2026-11-16T08:00:00.000Z"),
      makeItem("sun-last-week", "2026-11-15T23:00:00.000Z"),
      makeItem("mon-last-week", "2026-11-09T01:00:00.000Z"),
      makeItem("sun-earlier", "2026-11-08T23:59:00.000Z"),
    ];

    const result = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });

    assert.deepEqual(
      result.dateGroups.map((group) => [group.key, group.label, group.items.map((item) => item.card.id)]),
      [
        ["week:this", "This week", ["wed-today", "tue-yesterday", "mon-this-week"]],
        ["week:last", "Last week", ["sun-last-week", "mon-last-week"]],
        ["earlier", "Earlier", ["sun-earlier"]],
      ],
    );
  });

  it("respects timezone boundaries for Monday-based calendar weeks", () => {
    // 2026-11-15T16:30:00Z is Monday 2026-11-16 00:30 in Asia/Shanghai, still Sunday Nov 15 in UTC.
    const boundary = makeItem("boundary", "2026-11-15T16:30:00.000Z");

    const utcResult = buildArtifactHomeGroups([boundary], {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });
    assert.equal(utcResult.dateGroups[0]?.key, "week:last");

    const shanghaiResult = buildArtifactHomeGroups([boundary], {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "Asia/Shanghai",
      now: NOW_WED_UTC,
    });
    assert.equal(shanghaiResult.dateGroups[0]?.key, "week:this");
  });

  it("adaptively splits This week or Last week into calendar days when that week reaches 8 items in Grid view", () => {
    assert.equal(ADAPTIVE_WEEK_SPLIT_THRESHOLD, 8);
    // Friday Nov 20, 2026 15:00 UTC so This week has 5 distinct days and Last week includes Mon Nov 9 (>7d ago).
    const fridayNow = Date.parse("2026-11-20T15:00:00.000Z");

    const thisWeekItems = Array.from({ length: 8 }, (_, idx) => {
      const day = idx < 3 ? "20" : idx < 6 ? "19" : idx === 6 ? "18" : "16";
      return makeItem(`tw-${idx}`, `2026-11-${day}T${String(14 - idx).padStart(2, "0")}:00:00.000Z`);
    });
    const lastWeekFew = [
      makeItem("lw-few-1", "2026-11-13T10:00:00.000Z"),
      makeItem("lw-few-2", "2026-11-10T10:00:00.000Z"),
    ];

    const splitThisKeepLast = buildArtifactHomeGroups([...thisWeekItems, ...lastWeekFew], {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en-US",
      timeZone: "UTC",
      now: fridayNow,
    });

    assert.deepEqual(
      splitThisKeepLast.dateGroups.map((group) => [group.key, group.label, group.items.length]),
      [
        ["day:2026-11-20", "Today", 3],
        ["day:2026-11-19", "Yesterday", 3],
        ["day:2026-11-18", "Wed, Nov 18", 1],
        ["day:2026-11-16", "Mon, Nov 16", 1],
        ["week:last", "Last week", 2],
      ],
    );

    // Now put 8 items in Last week (spanning Mon Nov 9 .. Fri Nov 13) and only 2 in This week.
    const thisWeekFew = [
      makeItem("tw-few-1", "2026-11-20T10:00:00.000Z"),
      makeItem("tw-few-2", "2026-11-18T10:00:00.000Z"),
    ];
    const lastWeekMany = Array.from({ length: 8 }, (_, idx) => {
      const day = idx < 4 ? "13" : idx < 7 ? "11" : "09";
      return makeItem(`lw-${idx}`, `2026-11-${day}T${String(14 - idx).padStart(2, "0")}:00:00.000Z`);
    });

    const keepThisSplitLast = buildArtifactHomeGroups([...thisWeekFew, ...lastWeekMany], {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en-US",
      timeZone: "UTC",
      now: fridayNow,
    });

    assert.deepEqual(
      keepThisSplitLast.dateGroups.map((group) => [group.key, group.label, group.items.length]),
      [
        ["week:this", "This week", 2],
        ["day:2026-11-13", "Fri, Nov 13", 4],
        ["day:2026-11-11", "Wed, Nov 11", 3],
        ["day:2026-11-09", "Mon, Nov 9", 1],
      ],
    );
  });

  it("always groups List view by calendar day (Today, Yesterday, weekday + date < 7d, Earlier)", () => {
    const items = [
      makeItem("a", "2026-11-18T12:00:00.000Z"),
      makeItem("b", "2026-11-17T12:00:00.000Z"),
      makeItem("c", "2026-11-13T12:00:00.000Z"),
      makeItem("d", "2026-11-11T12:00:00.000Z"),
      makeItem("e", "2026-11-01T12:00:00.000Z"),
    ];

    const result = buildArtifactHomeGroups(items, {
      view: "list",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en-US",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });

    assert.deepEqual(
      result.dateGroups.map((group) => [group.key, group.label, group.items.map((item) => item.card.id)]),
      [
        ["day:2026-11-18", "Today", ["a"]],
        ["day:2026-11-17", "Yesterday", ["b"]],
        ["day:2026-11-13", "Fri, Nov 13", ["c"]],
        ["earlier", "Earlier", ["d", "e"]],
      ],
    );
  });

  it("extracts For you items without duplicating them in date groups below", () => {
    const items = [
      makeItem("mentioned", "2026-11-18T12:00:00.000Z", { news: { mentioned: true } }),
      makeItem("comments", "2026-11-17T12:00:00.000Z", { news: { newComments: 3 } }),
      makeItem("version", "2026-11-10T12:00:00.000Z", { news: { newerVersion: true } }),
      makeItem("plain", "2026-11-18T09:00:00.000Z"),
    ];

    const result = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });

    assert.deepEqual(result.forYou.map((item) => item.card.id), ["mentioned", "comments", "version"]);
    assert.deepEqual(result.dateGroups.map((group) => group.items.map((item) => item.card.id)), [["plain"]]);
  });

  it("sorts and groups remaining items by openedAt ?? updatedAt when byOpened is true", () => {
    const items = [
      makeItem("old-update-recently-opened", "2026-10-01T12:00:00.000Z", { openedAt: "2026-11-18T11:00:00.000Z" }),
      makeItem("newer-update-never-opened", "2026-11-17T12:00:00.000Z", { openedAt: null }),
    ];

    const byOpened = buildArtifactHomeGroups(items, {
      view: "list",
      status: "unsettled",
      searching: false,
      byOpened: true,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });
    assert.deepEqual(
      byOpened.dateGroups.map((group) => [group.label, group.items.map((item) => item.card.id)]),
      [
        ["Today", ["old-update-recently-opened"]],
        ["Yesterday", ["newer-update-never-opened"]],
      ],
    );

    const byUpdated = buildArtifactHomeGroups(items, {
      view: "list",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });
    assert.deepEqual(
      byUpdated.dateGroups.map((group) => [group.label, group.items.map((item) => item.card.id)]),
      [
        ["Yesterday", ["newer-update-never-opened"]],
        ["Earlier", ["old-update-recently-opened"]],
      ],
    );
  });

  it("returns a flat list without For you or date headings while searching", () => {
    const items = [
      makeItem("mentioned", "2026-11-18T12:00:00.000Z", { news: { mentioned: true } }),
      makeItem("settled-plain", "2026-11-18T10:00:00.000Z", { settled: SETTLED }),
      makeItem("open", "2026-11-17T10:00:00.000Z"),
    ];

    const result = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "unsettled",
      searching: true,
      byOpened: false,
      labels: LABELS,
      locale: "en",
      timeZone: "UTC",
      now: NOW_WED_UTC,
    });

    assert.equal(result.searching, true);
    assert.deepEqual(result.forYou, []);
    assert.deepEqual(result.dateGroups, []);
    assert.deepEqual(result.visible.map((item) => item.card.id), ["mentioned", "open"]);
    assert.equal(result.hiddenSettledCount, 1);
  });

  it("enforces settled visibility, mention/newComment exceptions, and dimming rules", () => {
    const active = makeItem("active", "2026-11-18T12:00:00.000Z");
    const settledPlain = makeItem("settled-plain", "2026-11-18T11:00:00.000Z", { settled: SETTLED });
    const settledNewVersionOnly = makeItem("settled-new-ver", "2026-11-18T10:30:00.000Z", {
      settled: SETTLED,
      news: { newerVersion: true },
    });
    const settledMentioned = makeItem("settled-mentioned", "2026-11-18T10:00:00.000Z", {
      settled: SETTLED,
      news: { mentioned: true },
    });
    const settledNewComment = makeItem("settled-comment", "2026-11-18T09:00:00.000Z", {
      settled: SETTLED,
      news: { newComments: 1 },
    });
    const items = [active, settledPlain, settledNewVersionOnly, settledMentioned, settledNewComment];

    const unsettled = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      now: NOW_WED_UTC,
      timeZone: "UTC",
    });
    assert.deepEqual(
      unsettled.visible.map((item) => item.card.id),
      ["active", "settled-mentioned", "settled-comment"],
    );
    assert.equal(unsettled.hiddenSettledCount, 2);
    assert.equal(unsettled.dimmedSettledCount, 0);
    assert.equal(isArtifactDimmed(settledMentioned, "unsettled", true), false);

    const all = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "all",
      searching: false,
      byOpened: false,
      labels: LABELS,
      now: NOW_WED_UTC,
      timeZone: "UTC",
    });
    assert.equal(all.visible.length, 5);
    assert.equal(all.hiddenSettledCount, 0);
    assert.equal(all.dimmedSettledCount, 4);
    assert.equal(isArtifactDimmed(active, "all", true), false);
    assert.equal(isArtifactDimmed(settledPlain, "all", true), true);
    assert.equal(isArtifactDimmed(settledMentioned, "all", true), true);

    const settledOnly = buildArtifactHomeGroups(items, {
      view: "grid",
      status: "settled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      now: NOW_WED_UTC,
      timeZone: "UTC",
    });
    assert.deepEqual(
      settledOnly.visible.map((item) => item.card.id),
      ["settled-plain", "settled-new-ver", "settled-mentioned", "settled-comment"],
    );
    assert.equal(settledOnly.hiddenSettledCount, 0);
    assert.equal(settledOnly.dimmedSettledCount, 0);
    assert.equal(isArtifactDimmed(settledPlain, "settled", true), false);

    // Flag off: settled field absent -> settledEnabled = false, status forced to "all", nothing hidden or dimmed.
    const flagOffItems = [
      makeItem("off-1", "2026-11-18T12:00:00.000Z", { hasSettledField: false }),
    ];
    const flagOff = buildArtifactHomeGroups(flagOffItems, {
      view: "grid",
      status: "unsettled",
      searching: false,
      byOpened: false,
      labels: LABELS,
      now: NOW_WED_UTC,
      timeZone: "UTC",
    });
    assert.equal(flagOff.settledEnabled, false);
    assert.equal(flagOff.status, "all");
    assert.equal(isArtifactVisibleForStatus(settledPlain, "unsettled", false), true);
    assert.equal(isArtifactDimmed(settledPlain, "all", false), false);
  });
});
