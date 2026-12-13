import { validateAnnouncementPresentation, validateAnnouncementAudience, matchesAnnouncementRules, matchesAnnouncementDevices, announcementRuleFlagKeys, announcementRulesNeedComputers, ANNOUNCEMENT_COMPUTER_ACTIVE_DAYS, type AnnouncementAudience, type AnnouncementClient, type AnnouncementRuleContext, type AnnouncementRulePlatform } from "@botiverse/raft-shared";
import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import {
  currentDate,
  DISPLAY_LOCALES,
  normalizeDisplayLocale,
  type Announcement,
  type AnnouncementContent,
  type AnnouncementContentByLocale,
  type AnnouncementPage,
  type DisplayLocale,
  type ServerId,
} from "@botiverse/raft-shared";
import {
  announcementSeriesKey,
  effectiveAnnouncementStatus as computeEffectiveAnnouncementStatus,
  findAnnouncementReplacement,
  groupAnnouncementsBySeries,
  type AnnouncementEffectiveStatus as SharedAnnouncementEffectiveStatus,
  type AnnouncementLifecycleStatus,
  type AnnouncementReplacement,
} from "@botiverse/raft-shared/announcement-version-rules";
import { getDb } from "../db/index";
import { safeAddTraceEvent } from "../tracing/semanticTrace";
import { evaluateFeatureFlags } from "./featureFlagService";
import {
  announcementAuditEvents,
  announcements,
  userAnnouncementDismissals,
  users,
  servers,
  serverMembers,
  machines,
} from "../db/schema";

export type {
  Announcement,
  AnnouncementContent,
  AnnouncementContentByLocale,
  AnnouncementPage,
  DisplayLocale,
};

export type AnnouncementStatus = AnnouncementLifecycleStatus;
export type AnnouncementEffectiveStatus = SharedAnnouncementEffectiveStatus;
export type AnnouncementAuditAction =
  | "deleted"
  | "created"
  | "updated"
  | "priority_updated"
  | "published"
  | "scheduled"
  | "schedule_updated"
  | "schedule_cancelled"
  | "activated"
  | "expired"
  | "version_created";

export interface AnnouncementDraftInput {
  defaultLocale: DisplayLocale;
  content: AnnouncementContentByLocale;
  audience?: AnnouncementAudience;
  startsAt?: Date | null;
  endsAt?: Date | null;
}

export interface AdminAnnouncement {
  id: string;
  defaultLocale: DisplayLocale;
  content: AnnouncementContentByLocale;
  status: AnnouncementStatus;
  effectiveStatus: AnnouncementEffectiveStatus;
  audience: AnnouncementAudience;
  deliveryVersion: number;
  startsAt: string | null;
  endsAt: string | null;
  publishedAt: string | null;
  activatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  publishedByUserId: string | null;
}

type AnnouncementRow = typeof announcements.$inferSelect;

function validateContentEntry(content: AnnouncementContent): AnnouncementContent {
  if (
    typeof content.title !== "string"
    || content.title.trim().length === 0
    || content.title.length > 200
  ) {
    throw new Error("each localized title must contain 1-200 characters");
  }
  if (!Array.isArray(content.pages) || content.pages.length === 0 || content.pages.length > 20) {
    throw new Error("each locale must contain 1-20 pages");
  }
  return {
    ...validateAnnouncementPresentation(content),
    title: content.title.trim(),
    pages: content.pages.map((page) => {
      if (
        typeof page.body !== "string"
        || page.body.trim().length === 0
        || page.body.length > 20_000
      ) {
        throw new Error("each localized page body must contain 1-20000 characters");
      }
      if (
        page.title !== undefined
        && (typeof page.title !== "string" || page.title.length > 200)
      ) {
        throw new Error("localized page titles must contain at most 200 characters");
      }
      return {
        body: page.body,
        ...(page.title === undefined ? {} : { title: page.title }),
      };
    }),
  };
}

export function validateLocalizedContent(
  defaultLocale: DisplayLocale,
  rawContent: AnnouncementContentByLocale,
): AnnouncementContentByLocale {
  if (!DISPLAY_LOCALES.includes(defaultLocale)) {
    throw new Error(`defaultLocale must be one of ${DISPLAY_LOCALES.join(", ")}`);
  }
  if (!rawContent || typeof rawContent !== "object" || Array.isArray(rawContent)) {
    throw new Error("content must be an object keyed by locale");
  }

  const unsupportedLocales = Object.keys(rawContent)
    .filter((locale) => !DISPLAY_LOCALES.includes(locale as DisplayLocale));
  if (unsupportedLocales.length > 0) {
    throw new Error(`unsupported announcement locale: ${unsupportedLocales[0]}`);
  }

  const content: AnnouncementContentByLocale = {};
  for (const locale of DISPLAY_LOCALES) {
    const entry = rawContent[locale];
    if (entry !== undefined) content[locale] = validateContentEntry(entry);
  }
  const fallback = content[defaultLocale];
  if (!fallback) {
    throw new Error("content must include defaultLocale");
  }
  const pageCount = fallback.pages.length;
  for (const locale of DISPLAY_LOCALES) {
    const entry = content[locale];
    if (entry && (entry.displayMode ?? "modal") !== (fallback.displayMode ?? "modal")) {
      throw new Error("all localized content must use the same display mode");
    }
    if (entry && entry.pages.length !== pageCount) {
      throw new Error("all localized content must use the same page count and order");
    }
  }
  return content;
}

function validateWindow(startsAt: Date | null | undefined, endsAt: Date | null | undefined): void {
  if (startsAt && Number.isNaN(startsAt.getTime())) throw new Error("startsAt must be a valid date");
  if (endsAt && Number.isNaN(endsAt.getTime())) throw new Error("endsAt must be a valid date");
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
    throw new Error("endsAt must be later than startsAt");
  }
}

function storedContent(row: AnnouncementRow): AnnouncementContentByLocale {
  const content: AnnouncementContentByLocale = { ...row.localizedContent };
  content[row.defaultLocale] = {
    ...row.localizedContent?.[row.defaultLocale],
    title: row.title,
    pages: row.pages,
  };
  return content;
}

export function resolveAnnouncementContent(
  row: Pick<AnnouncementRow, "title" | "pages" | "defaultLocale" | "localizedContent">,
  preferredLocale?: string | null,
): { locale: DisplayLocale; content: AnnouncementContent } {
  const content = storedContent(row as AnnouncementRow);
  const normalized = normalizeDisplayLocale(preferredLocale);
  const locale = normalized && content[normalized] ? normalized : row.defaultLocale;
  const resolved = content[locale] ?? content[row.defaultLocale];
  if (!resolved) {
    // Rows created before localized content was introduced always retain their
    // default title/pages columns, so this branch is a defensive fallback only.
    return { locale: row.defaultLocale, content: { title: row.title, pages: row.pages } };
  }
  return { locale, content: resolved };
}

function toAnnouncement(row: AnnouncementRow, preferredLocale?: string | null, serverId?: ServerId): Announcement {
  const { locale, content } = resolveAnnouncementContent(row, preferredLocale);
  const startsAt = row.startsAt ?? row.publishedAt ?? row.createdAt;
  const serverScoped = row.audience.type === "server_members" || row.audience.type === "server_users";
  if (serverScoped && !serverId) throw new Error("server-scoped delivery requires an eligible Server context");
  return {
    id: row.id,
    ...validateAnnouncementPresentation(content),
    title: content.title,
    pages: content.pages,
    publishedAt: (row.publishedAt ?? startsAt).toISOString(),
    startsAt: startsAt.toISOString(),
    endsAt: row.endsAt?.toISOString() ?? null,
    locale,
    deliveryVersion: row.deliveryVersion,
    deliveryScope: serverScoped && serverId
      ? { type: "server", serverId }
      : { type: "account" },
  };
}

export function effectiveAnnouncementStatus(
  row: Pick<AnnouncementRow, "status" | "startsAt" | "endsAt">,
  now = currentDate(),
  replacedBy: AnnouncementReplacement | null = null,
): AnnouncementEffectiveStatus {
  return computeEffectiveAnnouncementStatus(row, now, replacedBy);
}

function toAdminAnnouncement(
  row: AnnouncementRow,
  now = currentDate(),
  replacedBy: AnnouncementReplacement | null = null,
): AdminAnnouncement {
  return {
    id: row.id,
    defaultLocale: row.defaultLocale,
    content: storedContent(row),
    status: row.status,
    effectiveStatus: effectiveAnnouncementStatus(row, now, replacedBy),
    audience: row.audience,
    deliveryVersion: row.deliveryVersion,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdByUserId: row.createdByUserId,
    updatedByUserId: row.updatedByUserId,
    publishedByUserId: row.publishedByUserId,
  };
}

function normalizedDraftValues(input: AnnouncementDraftInput) {
  const content = validateLocalizedContent(input.defaultLocale, input.content);
  validateWindow(input.startsAt, input.endsAt);
  const fallback = content[input.defaultLocale];
  if (!fallback) throw new Error("content must include defaultLocale");
  return {
    title: fallback.title,
    pages: fallback.pages,
    defaultLocale: input.defaultLocale,
    localizedContent: content,
    audience: validateAnnouncementAudience(input.audience),
    startsAt: input.startsAt ?? null,
    endsAt: input.endsAt ?? null,
  };
}


async function recordActivationIfNeeded(
  announcementId: string,
  now = currentDate(),
): Promise<void> {
  const db = getDb();
  await db.transaction(async (tx) => {
    const [activated] = await tx
      .update(announcements)
      .set({ activatedAt: sql`${announcements.startsAt}` })
      .where(and(
        eq(announcements.id, announcementId),
        eq(announcements.status, "published"),
        isNull(announcements.deletedAt),
        lte(announcements.startsAt, now),
        isNull(announcements.activatedAt),
      ))
      .returning({
        id: announcements.id,
        startsAt: announcements.startsAt,
      });
    if (!activated) return;
    await tx.insert(announcementAuditEvents).values({
      announcementId,
      actorUserId: null,
      action: "activated",
      createdAt: activated.startsAt ?? now,
    });
  });
}

/**
 * A newly onboarded account is not eligible in the auth session family that
 * completed its first final handoff. Refresh/token rotation keeps the family,
 * while a fresh login creates a new one. Missing-family legacy tokens fail
 * closed until the next family-bearing login.
 */
/**
 * REMOVED 2026-08-07: `isEligibleAfterOnboarding`.
 *
 * It gated announcements on an ACCOUNT-GLOBAL fact (`users.firstOnboardingCompletedAt`
 * plus the login family that first completed onboarding), while the onboarding surface
 * it was protecting is PER-SERVER (`serverMembers.setupHandoffAcknowledgedAt`). The
 * mismatch is why it read like a broken check.
 *
 * The client already suppresses announcements per-server while that server's setup is
 * incomplete (`onboardingAnnouncementGateStore` <- `ServerSetupProjectionGate`), so the
 * only case this function uniquely covered was: "same login session, onboarding dialog
 * just closed". @cindyz decided on 2026-08-07 to move that to the client too, explicitly
 * accepting that the client's in-memory memory is lost on refresh -- i.e. finishing
 * onboarding and reloading may now show an announcement.
 *
 * ⚠️ It also deliberately overturns a fail-closed choice @John made on 2026-07-29 when
 * writing migration 0209 ("未完成用户保持 null / fail closed", `#wg-announcement:cae212f5`
 * msg c65a874b): users with neither a handoff ack nor `profile_setup_completed_at` were
 * left null on purpose so they would never receive announcements. Those users are now
 * governed by the per-server client gate alone. This is a product decision, not cleanup
 * of an oversight -- do not "restore" it from that record.
 */
/**
 * Returns at most one announcement: the OLDEST still-live row this user has not
 * finished reading or explicitly skipped for this request. A future scheduled
 * row does not hide a currently active one.
 *
 * ⚠️ THIS DELIBERATELY REPLACES AN EARLIER INVARIANT — do not "restore" it.
 * Until 2026-08-07 this function took only the NEWEST started row and returned
 * nothing if that row was expired/ended/dismissed. `"expired"` sat in the WHERE
 * clause on purpose so an expired newest row would still win the ordering and
 * then suppress everything behind it, guaranteeing that "dismissal, manual
 * expiry, or natural end never resurrects an older campaign".
 *
 * @cindyz decided on 2026-08-07 that a user should instead work through every
 * live announcement they have not read, oldest first, so an older unread row now
 * DOES surface after a newer one. That is the intended product behaviour, not a
 * regression. Admin-managed priority now sorts first, descending; equal priorities
 * retain this oldest-first order. Existing rows default to priority 0.
 *
 * Dismissal participates in SELECTION rather than being checked afterwards: a
 * post-check would make "the oldest row is already read" collapse to "no
 * announcement", which is the old defect facing the other way.
 */
/**
 * `audience.clients` narrows any audience to native App builds named by the
 * request's User-Agent (parseRaftAppClient). It is part of selection for the
 * same reason as membership: a client-filtered older row must not hide a newer
 * row this client may see. A constraint the request does not state (no build
 * number, no build type, no App at all) excludes it.
 */
function clientEligibility(client: AnnouncementClient | null | undefined) {
  if (!client) return sql`not (${announcements.audience} ? 'clients')`;
  return sql`(not (${announcements.audience} ? 'clients') or exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(${announcements.audience}->'clients') = 'array' then ${announcements.audience}->'clients' else '[]'::jsonb end) c
    where c->>'platform' = ${client.platform}
      and (not (c ? 'buildTypes') or (${client.buildType ?? null}::text is not null and c->'buildTypes' @> to_jsonb(${client.buildType ?? null}::text)))
      and (not (c ? 'minBuild') or (${client.buildNumber ?? null}::bigint is not null and (c->>'minBuild')::bigint <= ${client.buildNumber ?? null}::bigint))
      and (not (c ? 'maxBuild') or (${client.buildNumber ?? null}::bigint is not null and (c->>'maxBuild')::bigint >= ${client.buildNumber ?? null}::bigint))
  ))`;
}

/**
 * `audience.appMinBuilds` (#raft-operations:#17): a request from a named App
 * must state a build at or above that platform's floor; every other request
 * (web, desktop, unrecognised client, an App not named) passes. Mirrors
 * matchesAnnouncementAppMinBuilds.
 */
function appMinBuildEligibility(client: AnnouncementClient | null | undefined) {
  if (!client) return sql`true`;
  return sql`(not coalesce(${announcements.audience}->'appMinBuilds' ? ${client.platform}, false)
    or (${client.buildNumber ?? null}::bigint is not null and (${announcements.audience}->'appMinBuilds'->>${client.platform})::bigint <= ${client.buildNumber ?? null}::bigint))`;
}

/**
 * Versions (task #38, #14892). A row is replaced once a later published or
 * expired, undeleted version of its series has started; the replacement takes
 * over in the same request, so there is never a gap or two versions at once.
 * Expiring the later version does not bring an earlier one back.
 *
 * Mirrors `@botiverse/raft-shared/announcement-version-rules` (`findAnnouncementReplacement`
 * / `isAnnouncementVersionActive`); pinned against the shared TypeScript predicates
 * in `announcementVersions.test.ts`.
 */
function notReplaced(now: Date) {
  return sql`not exists (
    select 1 from announcements later
    where coalesce(later.series_id, later.id) = coalesce(${announcements.seriesId}, ${announcements.id})
      and later.version > ${announcements.version}
      and later.status in ('published', 'expired')
      and later.deleted_at is null
      and later.starts_at <= ${now.toISOString()}::timestamptz
  )`;
}

/**
 * SQL predicate for whether an `announcements` row is the currently active/displayed
 * version of its series at `now`. Shared by `listUndismissedForUser`
 * and the SQL-vs-shared-TS equivalence test in `announcementVersions.test.ts`.
 */
export function announcementActiveVersionSql(now: Date): SQL {
  return and(
    eq(announcements.status, "published"),
    isNull(announcements.deletedAt),
    lte(announcements.startsAt, now),
    or(isNull(announcements.endsAt), gt(announcements.endsAt, now)),
    notReplaced(now),
  )!;
}

/**
 * A dismissal of an earlier version counts for this one from its
 * `dismissal_floor_version` on: a version published "show again" has its own
 * number as the floor, otherwise it inherits the previous version's floor.
 *
 * Mirrors `isAnnouncementDismissedBySeries` in
 * `@botiverse/raft-shared/announcement-version-rules`; pinned in
 * `announcementVersions.test.ts`.
 */
function notDismissedEarlierVersion(userId: string) {
  return sql`(${announcements.dismissalFloorVersion} >= ${announcements.version} or not exists (
    select 1 from ${userAnnouncementDismissals} d
    join announcements earlier on earlier.id = d.announcement_id
    where d.user_id = ${userId}
      and coalesce(earlier.series_id, earlier.id) = coalesce(${announcements.seriesId}, ${announcements.id})
      and earlier.version >= ${announcements.dismissalFloorVersion}
      and earlier.version < ${announcements.version}
  ))`;
}

/**
 * SQL predicate for whether `userId` has NOT dismissed `announcements` either
 * directly (via the `user_announcement_dismissals` left join on `(announcement_id, user_id)`)
 * or via an earlier version at or above `dismissal_floor_version`.
 */
export function announcementUndismissedBySeriesSql(userId: string): SQL {
  return and(
    isNull(userAnnouncementDismissals.userId),
    notDismissedEarlierVersion(userId),
  )!;
}

/** Apply targeting before oldest-first selection; context alone never grants membership. */
function audienceEligibility(userId: string, serverId?: ServerId, client?: AnnouncementClient | null) {
  const currentMember = serverId ? sql`exists (
    select 1 from ${serverMembers} join ${servers} on ${servers.id} = ${serverMembers.serverId}
    where ${serverMembers.userId} = ${userId} and ${serverMembers.serverId} = ${serverId}
      and ${servers.deletedAt} is null and ${servers.kind} <> 'joint_storage'
      and ${serverMembers.role} <> 'guest'
  )` : sql`false`;
  // Guest is a Server role. A normal membership elsewhere must not grant
  // delivery while viewing a Server as Guest. Context-free clients may receive
  // account announcements only when the account is not Guest-only.
  const guestInServer = serverId ? sql`exists (
    select 1 from ${serverMembers} join ${servers} on ${servers.id} = ${serverMembers.serverId}
    where ${serverMembers.userId} = ${userId}
      and ${serverMembers.serverId} = ${serverId} and ${serverMembers.role} = 'guest'
      and ${servers.deletedAt} is null and ${servers.kind} <> 'joint_storage'
  )` : sql`false`;
  const guestOnly = sql`(exists (
    select 1 from ${serverMembers} join ${servers} on ${servers.id} = ${serverMembers.serverId}
    where ${serverMembers.userId} = ${userId} and ${serverMembers.role} = 'guest'
      and ${servers.deletedAt} is null and ${servers.kind} <> 'joint_storage'
  ) and not exists (
    select 1 from ${serverMembers} join ${servers} on ${servers.id} = ${serverMembers.serverId}
    where ${serverMembers.userId} = ${userId} and ${serverMembers.role} <> 'guest'
      and ${servers.deletedAt} is null and ${servers.kind} <> 'joint_storage'
  ))`;
  return sql`(not ${guestInServer} and not ${guestOnly}) and ${clientEligibility(client)} and ${appMinBuildEligibility(client)} and (
    ${announcements.audience}->>'type' = 'all'
    or (${announcements.audience}->>'type' = 'users' and ${announcements.audience}->'userIds' @> ${JSON.stringify([userId])}::jsonb)
    or (${currentMember} and (
      (${announcements.audience}->>'type' = 'server_members' and ${announcements.audience}->'serverIds' @> ${JSON.stringify([serverId])}::jsonb)
      or (${announcements.audience}->>'type' = 'server_users' and exists (
        select 1 from jsonb_array_elements(case when ${announcements.audience}->>'type' = 'server_users' then ${announcements.audience}->'targets' else '[]'::jsonb end) target
        where target->>'serverId' = ${serverId ?? null} and target->'userIds' @> ${JSON.stringify([userId])}::jsonb
      ))
    ))
  )`;
}

/** The client platform as audience rules name it; `unknown` (older clients, no header) is null. */
export function announcementRulePlatform(platform: string | null | undefined): AnnouncementRulePlatform | null {
  switch (platform) {
    case "web": case "pwa": return "web";
    case "mobile_web": return "mobile_web";
    case "desktop_app": return "desktop";
    case "ios": case "android": case "harmonyos": return platform;
    default: return null;
  }
}

/**
 * `audience.rules` (task #31) need facts SQL alone cannot cheaply give (feature
 * flags, the request's platform), so they are checked here, after the SQL
 * eligibility above and in the same priority/oldest-first order. The facts are
 * read once per request, and only when a candidate row carries rules.
 */
/**
 * A Server's in-use Computer versions, for the computer_version condition. Every
 * user of a Server asks on every load, so the answer is kept per Server for a
 * few minutes (Tenny, #raft-operations:431aa0ae); an upgrade shows up within that.
 */
const COMPUTER_VERSIONS_TTL_MS = 5 * 60_000;
const COMPUTER_VERSIONS_MAX_SERVERS = 10_000;
const computerVersionsCache = new Map<string, { at: number; versions: Array<string | null> }>();

export function resetAnnouncementComputerVersionsCacheForTest(): void {
  computerVersionsCache.clear();
}

async function serverComputerVersions(serverId: ServerId, now: Date): Promise<Array<string | null>> {
  const cached = computerVersionsCache.get(serverId);
  if (cached && now.getTime() - cached.at < COMPUTER_VERSIONS_TTL_MS && now.getTime() >= cached.at) return cached.versions;
  const since = new Date(now.getTime() - ANNOUNCEMENT_COMPUTER_ACTIVE_DAYS * 24 * 60 * 60_000);
  // A Computer that never connected has no last_heartbeat and is not "in use";
  // a deleted Computer has no row.
  const rows = await getDb()
    .select({ version: machines.computerVersion })
    .from(machines)
    .where(and(eq(machines.serverId, serverId), sql`${machines.lastHeartbeat} >= ${since}`));
  const versions = rows.map((row) => row.version);
  if (computerVersionsCache.size >= COMPUTER_VERSIONS_MAX_SERVERS) computerVersionsCache.clear();
  computerVersionsCache.set(serverId, { at: now.getTime(), versions });
  return versions;
}

async function loadRuleContext(
  userId: string,
  serverId: ServerId | undefined,
  platform: AnnouncementRulePlatform | null,
  now: Date,
  flagKeys: string[],
  needComputers = false,
): Promise<AnnouncementRuleContext | null> {
  const db = getDb();
  const [user] = await db
    .select({ createdAt: users.createdAt, displayLanguage: users.displayLanguage })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  const [server] = serverId
    ? await db
        .select({ createdAt: servers.createdAt, plan: servers.plan, role: serverMembers.role })
        .from(serverMembers)
        .innerJoin(servers, eq(servers.id, serverMembers.serverId))
        .where(and(
          eq(serverMembers.userId, userId),
          eq(serverMembers.serverId, serverId),
          isNull(servers.deletedAt),
          sql`${serverMembers.role} <> 'guest'`,
        ))
        .limit(1)
    : [];
  const evaluations = flagKeys.length === 0
    ? []
    : await evaluateFeatureFlags(flagKeys.map((key) => ({ key, userId, serverId: serverId ?? null })));
  const locale = DISPLAY_LOCALES.includes(user.displayLanguage as DisplayLocale) ? user.displayLanguage as DisplayLocale : null;
  return {
    now,
    accountCreatedAt: user.createdAt,
    locale,
    platform,
    server: server
      ? {
          createdAt: server.createdAt,
          plan: server.plan,
          role: server.role,
          ...(needComputers && serverId ? { computerVersions: await serverComputerVersions(serverId, now) } : {}),
        }
      : null,
    flags: new Map(evaluations.map((evaluation) => [evaluation.key, evaluation.enabled])),
  };
}

/** How many SQL-eligible rows one request inspects for rules. Live announcements are few. */
const RULE_SCAN_LIMIT = 100;

async function filterByRules<T extends { audience: AnnouncementAudience }>(
  rows: T[],
  userId: string,
  serverId: ServerId | undefined,
  platform: AnnouncementRulePlatform | null,
  now: Date,
): Promise<T[]> {
  const onDevice = rows.filter((row) => matchesAnnouncementDevices(row.audience.devices, platform));
  if (!onDevice.some((row) => row.audience.rules)) return onDevice;
  const flagKeys = [...new Set(onDevice.flatMap((row) => announcementRuleFlagKeys(row.audience.rules)))];
  const needComputers = onDevice.some((row) => announcementRulesNeedComputers(row.audience.rules));
  const ctx = await loadRuleContext(userId, serverId, platform, now, flagKeys, needComputers);
  if (!ctx) return [];
  return onDevice.filter((row) => matchesAnnouncementRules(row.audience.rules, ctx));
}

export async function listUndismissedForUser(
  userId: string,
  sessionFamilyId?: string,
  now = currentDate(),
  afterAnnouncementId?: string,
  serverId?: ServerId,
  client?: AnnouncementClient | null,
  sidebarLimit = 1,
  platform: AnnouncementRulePlatform | null = null,
): Promise<Announcement[]> {
  const db = getDb();
  const [user] = await db
    .select({ displayLanguage: users.displayLanguage })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return [];

  // Failed read-complete writes form a monotonic prefix of this stable queue:
  // the client can only fail the row it just received, then asks for the next
  // row. A single request-only frontier therefore represents an arbitrarily
  // long session without an ever-growing UUID list or a transport cap. It is
  // not a dismissal and is never persisted; a fresh session omits it and sees
  // the server-authoritative oldest unread row again.
  const [afterRow] = afterAnnouncementId
    ? await db
        .select({
          id: announcements.id,
          priority: announcements.priority,
          startsAt: announcements.startsAt,
          publishedAt: announcements.publishedAt,
          createdAt: announcements.createdAt,
        })
        .from(announcements)
        .where(and(eq(announcements.id, afterAnnouncementId), isNull(announcements.deletedAt)))
        .limit(1)
    : [];
  if (afterAnnouncementId && (!afterRow || !afterRow.startsAt)) return [];
  const afterPublishedAt = afterRow
    ? afterRow.publishedAt ?? afterRow.startsAt ?? afterRow.createdAt
    : undefined;
  const publishedOrder = sql<Date>`coalesce(${announcements.publishedAt}, ${announcements.startsAt}, ${announcements.createdAt})`;
  const afterTimeCondition = afterRow && afterPublishedAt
    ? or(
        gt(announcements.startsAt, afterRow.startsAt!),
        and(
          eq(announcements.startsAt, afterRow.startsAt!),
          gt(publishedOrder, afterPublishedAt),
        ),
        and(
          eq(announcements.startsAt, afterRow.startsAt!),
          eq(publishedOrder, afterPublishedAt),
          gt(announcements.createdAt, afterRow.createdAt),
        ),
        and(
          eq(announcements.startsAt, afterRow.startsAt!),
          eq(publishedOrder, afterPublishedAt),
          eq(announcements.createdAt, afterRow.createdAt),
          gt(announcements.id, afterRow.id),
        ),
      )
    : undefined;

  const afterCondition = afterRow
    ? or(lt(announcements.priority, afterRow.priority), and(eq(announcements.priority, afterRow.priority), afterTimeCondition))
    : undefined;

  // Sidebar cards and the dialog are exclusive per entry (@cindyz, 2026-10-29,
  // task #26). The head of the queue decides: a dialog head is returned alone,
  // exactly as before; a sidebar head brings up to `sidebarLimit` sidebar rows
  // that follow it in the same order, skipping dialog rows. The client shows
  // them one at a time and records each as read only when the reader moves on.
  const eligible = and(
    announcementActiveVersionSql(now),
    announcementUndismissedBySeriesSql(userId),
    audienceEligibility(userId, serverId, client),
    afterCondition,
  );
  const selectUnread = (where: SQL | undefined, limit: number) => db
    .select({ announcement: announcements })
    .from(announcements)
    // The user-id predicate belongs in the JOIN condition, never in WHERE: in
    // WHERE it turns this LEFT JOIN into an inner join and filters out exactly
    // the un-dismissed rows we are looking for.
    .leftJoin(
      userAnnouncementDismissals,
      and(
        eq(userAnnouncementDismissals.announcementId, announcements.id),
        eq(userAnnouncementDismissals.userId, userId),
      ),
    )
    .where(where)
    .orderBy(
      desc(announcements.priority),
      asc(announcements.startsAt),
      asc(publishedOrder),
      asc(announcements.createdAt),
      asc(announcements.id),
    )
    .limit(limit);

  // Rows carrying audience rules or devices are judged after SQL, so the scan reads a
  // bounded run of eligible rows and the first rule-matching one is the head.
  // The common case reads one row: a head without rules that is a dialog (or
  // asked alone) needs nothing more.
  const [first] = (await selectUnread(eligible, 1)).map((item) => item.announcement);
  if (!first) return [];
  const firstIsAlone = !first.audience.rules && matchesAnnouncementDevices(first.audience.devices, platform) && (sidebarLimit <= 1 || toAnnouncement(first, user.displayLanguage, serverId).displayMode !== "sidebar");
  const candidates = firstIsAlone ? [first] : await filterByRules(
    (await selectUnread(eligible, RULE_SCAN_LIMIT)).map((item) => item.announcement),
    userId,
    serverId,
    platform,
    now,
  );
  const row = candidates[0];
  if (!row) return [];
  const head = toAnnouncement(row, user.displayLanguage, serverId);
  if (sidebarLimit <= 1 || head.displayMode !== "sidebar") {
    await recordActivationIfNeeded(row.id, now);
    return [head];
  }
  // A sidebar head brings the sidebar rows that follow it in the same order,
  // skipping dialog rows. displayMode is the same in every locale
  // (validateLocalizedContent), so the default locale's value decides.
  const isSidebar = (item: typeof row) => (item.localizedContent as Record<string, { displayMode?: string } | undefined> | null)?.[item.defaultLocale]?.displayMode === "sidebar";
  const stack = [row, ...candidates.slice(1).filter(isSidebar)].slice(0, sidebarLimit);
  for (const item of stack) await recordActivationIfNeeded(item.id, now);
  return stack.map((item) => item.id === row.id ? head : toAnnouncement(item, user.displayLanguage, serverId));
}

/** Why a dismissal was not recorded; a bounded trace value. */
type DismissNotFoundReason = "unknown" | "deleted" | "draft" | "expired" | "not_started";

/**
 * Whether a dismissal of this row can be recorded at `now`. Only facts about
 * the announcement itself count: published, not deleted, already started.
 * A replaced version is recordable: a client that loaded it before a later
 * version replaced it still shows the old one until it refetches, and the
 * series' `dismissal_floor_version` rule carries that dismissal to the
 * replacing version. `ends_at` is not checked: a click just after the end
 * still records. Returns null when recordable.
 */
function dismissNotRecordableReason(
  row: { status: string; deletedAt: Date | null; startsAt: Date | null } | undefined,
  now: Date,
): DismissNotFoundReason | null {
  if (!row) return "unknown";
  if (row.deletedAt) return "deleted";
  if (row.status === "draft") return "draft";
  if (row.status !== "published") return "expired";
  // A published row without a start time has not started (`starts_at <= now` is not true in SQL).
  if (!row.startsAt || row.startsAt.getTime() > now.getTime()) return "not_started";
  return null;
}

/**
 * Records that `userId` has read `announcementId`.
 *
 * A dismissal is a fact about the reader ("I read X"), so at write time only
 * facts about the announcement itself are checked: it exists, is published, is
 * not deleted and has started (`dismissNotRecordableReason`). Audience
 * eligibility, audience rules and `ends_at` are not checked. They used to be,
 * and anything that changed between the row being shown and the click lost
 * the read: switching to another Server, upgrading a Computer under a
 * `computer_version` rule, a role or feature flag flip, the end time passing,
 * or a membership change. The user then saw the same announcement again.
 *
 * Dropping those checks is safe:
 * - Announcement ids are random UUIDs that reach a reader only through their
 *   own `/active` response.
 * - A dismissal row only suppresses delivery to that same user; it never
 *   changes what anyone else is shown.
 * - Draft, deleted, expired, unknown and not-yet-started ids still return
 *   false (the route answers the same 404 `announcement_not_found` for all of
 *   them), so the endpoint is not an existence oracle for unpublished
 *   announcements.
 *
 * Records an `announcement.dismiss` trace event with bounded fields only:
 * `outcome` (recorded | already_dismissed | not_found), `not_found_reason`
 * (only on not_found), and on recordable rows `ended`.
 */
export async function dismiss(
  userId: string,
  announcementId: string,
  now = currentDate(),
): Promise<boolean> {
  const db = getDb();
  const [row] = await db
    .select({ status: announcements.status, deletedAt: announcements.deletedAt, startsAt: announcements.startsAt, endsAt: announcements.endsAt })
    .from(announcements)
    .where(eq(announcements.id, announcementId))
    .limit(1);
  const notFoundReason = dismissNotRecordableReason(row, now);
  if (notFoundReason || !row) {
    safeAddTraceEvent("announcement.dismiss", () => ({ outcome: "not_found", not_found_reason: notFoundReason ?? "unknown" }));
    return false;
  }
  // Dismissal rows may come from readers outside the announcement's audience
  // (audience and rules are not checked above). Anything that later counts
  // dismissals, such as reach or read rates for operators, must count only
  // readers who were in the audience. This change rests on that assumption.
  const inserted = await db
    .insert(userAnnouncementDismissals)
    .values({ userId, announcementId })
    .onConflictDoNothing()
    .returning({ userId: userAnnouncementDismissals.userId });
  safeAddTraceEvent("announcement.dismiss", () => ({
    outcome: inserted.length > 0 ? "recorded" : "already_dismissed",
    ended: row.endsAt !== null && row.endsAt.getTime() <= now.getTime(),
  }));
  return true;
}

/**
 * Compatibility helper for trusted server-side fixtures. Operator callers use
 * createDraft + publishDraft so actor/audit state stays explicit.
 */
export async function publish(
  params: {
    title: string;
    pages: AnnouncementPage[];
    startsAt?: Date | null;
    endsAt?: Date | null;
  },
): Promise<Announcement> {
  const now = currentDate();
  const content = validateLocalizedContent("en", {
    en: { title: params.title, pages: params.pages },
  });
  validateWindow(params.startsAt, params.endsAt);
  const db = getDb();
  const [row] = await db
    .insert(announcements)
    .values({
      title: content.en?.title ?? params.title,
      pages: content.en?.pages ?? params.pages,
      defaultLocale: "en",
      localizedContent: content,
      status: "published",
      startsAt: params.startsAt ?? now,
      endsAt: params.endsAt ?? null,
      publishedAt: now,
    })
    .returning();
  return toAnnouncement(row, "en");
}

export async function createDraft(
  actorUserId: string,
  input: AnnouncementDraftInput,
): Promise<AdminAnnouncement> {
  const values = normalizedDraftValues(input);
  const db = getDb();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(announcements)
      .values({
        ...values,
        status: "draft",
        publishedAt: null,
        createdByUserId: actorUserId,
        updatedByUserId: actorUserId,
      })
      .returning();
    await tx.insert(announcementAuditEvents).values({
      announcementId: row.id,
      actorUserId,
      action: "created",
    });
    return toAdminAnnouncement(row);
  });
}

export async function updateDraft(
  actorUserId: string,
  announcementId: string,
  input: AnnouncementDraftInput,
): Promise<AdminAnnouncement | null> {
  const values = normalizedDraftValues(input);
  const db = getDb();
  const now = currentDate();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(announcements)
      .where(and(eq(announcements.id, announcementId), isNull(announcements.deletedAt)))
      .limit(1);
    if (!existing) return null;

    const deliveryChanged = JSON.stringify(existing.audience) !== JSON.stringify(values.audience) || JSON.stringify(storedContent(existing)) !== JSON.stringify(values.localizedContent) || existing.defaultLocale !== values.defaultLocale;
    if (existing.status === "published" && deliveryChanged) {
      throw new Error("published announcement content and audience are fixed");
    }

    if (existing.status === "published" && existing.startsAt && existing.startsAt.getTime() > now.getTime()) {
      if (!values.startsAt || values.startsAt.getTime() <= now.getTime()) {
        throw new Error("a scheduled announcement update must keep startsAt in the future");
      }
      const [row] = await tx
        .update(announcements)
        .set({
          ...values,
          updatedByUserId: actorUserId,
          updatedAt: now,
        })
        .where(and(
          eq(announcements.id, announcementId),
          eq(announcements.status, "published"),
          isNull(announcements.deletedAt),
        ))
        .returning();
      if (!row) return null;
      await tx.insert(announcementAuditEvents).values({
        announcementId,
        actorUserId,
        action: "schedule_updated",
      });
      return toAdminAnnouncement(row, now);
    }

    if (existing.status !== "draft") return null;
    const [row] = await tx
      .update(announcements)
      .set({
        ...values,
        deliveryVersion: existing.deliveryVersion + (deliveryChanged ? 1 : 0),
        updatedByUserId: actorUserId,
        updatedAt: now,
      })
      .where(and(eq(announcements.id, announcementId), isNull(announcements.deletedAt), eq(announcements.status, "draft")))
      .returning();
    if (!row) return null;
    await tx.insert(announcementAuditEvents).values({
      announcementId,
      actorUserId,
      action: "updated",
    });
    return toAdminAnnouncement(row);
  }, { isolationLevel: "serializable" });
}

export async function publishDraft(
  actorUserId: string,
  announcementId: string,
  now = currentDate(),
): Promise<AdminAnnouncement | null> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [draft] = await tx
      .select()
      .from(announcements)
      .where(and(eq(announcements.id, announcementId), isNull(announcements.deletedAt), eq(announcements.status, "draft")))
      .limit(1);
    if (!draft) return null;

    const startsAt = draft.startsAt ?? now;
    validateWindow(startsAt, draft.endsAt);
    if (draft.endsAt && draft.endsAt.getTime() <= now.getTime()) {
      throw new Error("endsAt must be in the future when publishing");
    }

    const [row] = await tx
      .update(announcements)
      .set({
        status: "published",
        startsAt,
        publishedAt: now,
        activatedAt: startsAt.getTime() <= now.getTime() ? now : null,
        publishedByUserId: actorUserId,
        updatedByUserId: actorUserId,
        updatedAt: now,
      })
      .where(and(eq(announcements.id, announcementId), isNull(announcements.deletedAt), eq(announcements.status, "draft")))
      .returning();
    if (!row) return null;
    if (startsAt.getTime() > now.getTime()) {
      await tx.insert(announcementAuditEvents).values({
        announcementId,
        actorUserId,
        action: "scheduled",
      });
    } else {
      await tx.insert(announcementAuditEvents).values([
        { announcementId, actorUserId, action: "published", createdAt: now },
        {
          announcementId,
          actorUserId: null,
          action: "activated",
          createdAt: new Date(now.getTime() + 1),
        },
      ]);
    }
    return toAdminAnnouncement(row, now);
  }, { isolationLevel: "serializable" });
}

export async function cancelScheduledAnnouncement(
  actorUserId: string,
  announcementId: string,
  now = currentDate(),
): Promise<AdminAnnouncement | null> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(announcements)
      .where(and(
        eq(announcements.id, announcementId),
        eq(announcements.status, "published"),
        isNull(announcements.deletedAt),
      ))
      .limit(1);
    if (!existing?.startsAt || existing.startsAt.getTime() <= now.getTime()) return null;

    const [row] = await tx
      .update(announcements)
      .set({
        status: "draft",
        publishedAt: null,
        publishedByUserId: null,
        activatedAt: null,
        updatedByUserId: actorUserId,
        updatedAt: now,
      })
      .where(and(
        eq(announcements.id, announcementId),
        eq(announcements.status, "published"),
        isNull(announcements.deletedAt),
      ))
      .returning();
    if (!row) return null;
    await tx.insert(announcementAuditEvents).values({
      announcementId,
      actorUserId,
      action: "schedule_cancelled",
    });
    return toAdminAnnouncement(row, now);
  }, { isolationLevel: "serializable" });
}

export async function expireAnnouncement(
  actorUserId: string,
  announcementId: string,
  now = currentDate(),
): Promise<AdminAnnouncement | null> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(announcements)
      .set({
        status: "expired",
        endsAt: now,
        updatedByUserId: actorUserId,
        updatedAt: now,
      })
      .where(and(
        eq(announcements.id, announcementId),
        eq(announcements.status, "published"),
        isNull(announcements.deletedAt),
        lte(announcements.startsAt, now),
      ))
      .returning();
    if (!row) return null;
    await tx.insert(announcementAuditEvents).values({
      announcementId,
      actorUserId,
      action: "expired",
    });
    return toAdminAnnouncement(row, now);
  });
}

export async function listAdminAnnouncements(now = currentDate()): Promise<AdminAnnouncement[]> {
  const db = getDb();
  const dueRows = await db
    .select({ id: announcements.id })
    .from(announcements)
    .where(and(
      eq(announcements.status, "published"),
      isNull(announcements.deletedAt),
      lte(announcements.startsAt, now),
      isNull(announcements.activatedAt),
    ));
  await Promise.all(dueRows.map((row) => recordActivationIfNeeded(row.id, now)));
  const rows = await db
    .select()
    .from(announcements)
    .where(isNull(announcements.deletedAt))
    .orderBy(desc(announcements.createdAt));
  const bySeries = groupAnnouncementsBySeries(rows);
  return rows.map((row) =>
    toAdminAnnouncement(
      row,
      now,
      findAnnouncementReplacement(row, bySeries.get(announcementSeriesKey(row)) ?? [row], now),
    ),
  );
}

export async function listAuditEvents(announcementId: string): Promise<Array<{
  id: string;
  announcementId: string;
  actorUserId: string | null;
  action: AnnouncementAuditAction;
  oldPriority: number | null;
  newPriority: number | null;
  createdAt: string;
}>> {
  await recordActivationIfNeeded(announcementId);
  const db = getDb();
  const rows = await db
    .select()
    .from(announcementAuditEvents)
    .where(eq(announcementAuditEvents.announcementId, announcementId))
    .orderBy(desc(announcementAuditEvents.createdAt));
  return rows.map((row) => ({
    id: row.id,
    announcementId: row.announcementId,
    actorUserId: row.actorUserId,
    action: row.action,
    oldPriority: row.oldPriority,
    newPriority: row.newPriority,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function getById(
  id: string,
  preferredLocale?: string | null,
  now = currentDate(),
): Promise<Announcement | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(announcements)
    .where(and(
      eq(announcements.id, id),
      eq(announcements.status, "published"),
      isNull(announcements.deletedAt),
      lte(announcements.startsAt, now),
    ))
    .limit(1);
  if (!row || (row.endsAt && row.endsAt.getTime() <= now.getTime())) return null;
  return toAnnouncement(row, preferredLocale);
}

export async function getLatest(
  preferredLocale?: string | null,
  now = currentDate(),
): Promise<Announcement | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(announcements)
    .where(and(
      eq(announcements.status, "published"),
      isNull(announcements.deletedAt),
      lte(announcements.startsAt, now),
    ))
    .orderBy(desc(announcements.startsAt), desc(announcements.publishedAt))
    .limit(1);
  if (!row || (row.endsAt && row.endsAt.getTime() <= now.getTime())) return null;
  return toAnnouncement(row, preferredLocale);
}
