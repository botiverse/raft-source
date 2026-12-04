// What an agent is told when a person changes its own access to an App
// (#proj-apps:#110): the App access notices app's notice, carried as the
// `app_event` (`{ ...notice, app: "app-access-notices", kind: "app_access" }`)
// the Server attaches to a `system.app-access-notices` notification, and its
// one-line summary (Sage's text). This schema is the one the app registers
// (agentNotice.schema); the Server sets `app_event` only on a payload that
// passes it.
//
// When: a person approved or denied the agent's own access request (a denial
// of more access to an agent that keeps what it had is `more_access_denied`),
// or turned its access off (its switch, a revoke, or the installation narrowed to
// selected agents). Not for a request denied by turning access off (the
// turn-off notice says it), an uninstall, or a change Raft made itself.
//
// Where: one inbox item per agent and App,
// `app:system.app-access-notices/app/<client key>`; a newer change takes
// the item's unread notice back, so only the latest stands. Never a wake:
// listed in the agent's inbox only (`delivery: "inbox"`), and dropped where
// the agent could not list it.
//
// Facts only: what changed, on which App and server, when, and whether the
// agent's own owner did it ("your owner") or someone else ("an owner/admin").
// Never a person's id or name, never a reason.
//
// Only on servers with `app_access_notices_v0` on (the agent's own server).
import { z } from "zod";

import { AGENT_INBOX_OBJECT_REF_MAX_CHARS, AGENT_INBOX_OBJECT_REF_PATTERN } from "./agentApiContract";
import { foldAgentOneLineText } from "./agentMessageText";
import { lazySchema } from "./lazySchema";

/** The app's registry id (`FirstPartyApp.id`, `app_event.app`, `enabledApps`). */
export const APP_ACCESS_NOTICES_APP_ID = "app-access-notices";
/** The app's key in the agent event queue and in inbox targets (`third_party_event.client_id`). */
export const APP_ACCESS_NOTICES_SYSTEM_APP = "system.app-access-notices";
/** What a notice is about (`app_event.kind`): the agent's access to an App, core's own. */
export const APP_ACCESS_NOTICE_KIND = "app_access";
/** A notice stays readable this long (7 days, the most an app event is kept). */
export const APP_ACCESS_NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The App's name as a notice carries it, in characters. */
export const APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS = 80;

/** The most scopes a "more access" denial names; more than that reads "more access". */
export const APP_ACCESS_NOTICE_SCOPES_MAX = 5;

/**
 * What changed. `request_denied`: a request of an agent that had no access
 * to the App; `more_access_denied`: a request for more of an agent that
 * already had access, which it keeps.
 */
export const APP_ACCESS_NOTICE_CHANGES = ["request_approved", "request_denied", "more_access_denied", "turned_off"] as const;
export type AppAccessNoticeChange = (typeof APP_ACCESS_NOTICE_CHANGES)[number];

const OBJECT_REF_PREFIX = "app/";

/**
 * The notice's `object.ref`: `app/<client key>` (the key `raft integration`
 * names the App by), or `app/<App id>` for a key an inbox ref can't carry.
 * One inbox item per agent and App.
 */
export function appAccessNoticeObjectRef(app: { id: string; key: string }): string {
  const byKey = `${OBJECT_REF_PREFIX}${app.key}`;
  return byKey.length <= AGENT_INBOX_OBJECT_REF_MAX_CHARS && AGENT_INBOX_OBJECT_REF_PATTERN.test(byKey) ? byKey : `${OBJECT_REF_PREFIX}${app.id}`;
}

export const appAccessAgentNoticeSchema = lazySchema("appAccessAgentNoticeSchema", () => z.object({
  change: z.enum(APP_ACCESS_NOTICE_CHANGES),
  /** The App (`app` is core's field of every app_event, so not that name): its id, key and name as shown. */
  integration: z.object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
  }).passthrough(),
  /** The agent's own server, by slug. */
  server: z.object({ slug: z.string() }).passthrough(),
  /** Who made the change: the agent's own owner, or someone else allowed to (a server owner or admin). Never their id. */
  by: z.enum(["your_owner", "owner_or_admin"]),
  /** When the change was made (ISO time). */
  at: z.string(),
  /** `more_access_denied`: the scopes the request asked for beyond the agent's access (absent or empty: not known). */
  scopes: z.array(z.string()).optional(),
}));

export type AppAccessAgentNotice = z.infer<typeof appAccessAgentNoticeSchema>;
/** AgentMessage.app_event of an App access notice. */
export type AppAccessAgentAppEvent = { app: typeof APP_ACCESS_NOTICES_APP_ID; kind: typeof APP_ACCESS_NOTICE_KIND } & AppAccessAgentNotice;

/** An App's name as a notice shows it: one line, at most APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS characters. */
export function appAccessNoticeAppName(name: string): string {
  const chars = Array.from(foldAgentOneLineText(name));
  return chars.length <= APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS ? chars.join("") : `${chars.slice(0, APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** `2026-11-25 08:50Z` (UTC, to the minute, as inbox rows write a time); the text as given when it isn't a time. */
function minuteUtc(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : `${at.toISOString().slice(0, 16).replace("T", " ")}Z`;
}

const ASK_FOR_IT = "If you still need it, ask your owner or an admin in a message, saying what you need it for.";
const ASK_FOR_MORE = "If you still need more, ask your owner or an admin in a message, saying what you need it for.";

/** What a denied request for more asked for: `the vault:write scope`, `the a and b scopes`, else `more access`. */
function askedFor(scopes: readonly string[] | undefined): string {
  const named = [...new Set((scopes ?? []).map((scope) => foldAgentOneLineText(scope)).filter((scope) => scope.length > 0))];
  if (named.length === 0 || named.length > APP_ACCESS_NOTICE_SCOPES_MAX) return "more access";
  if (named.length === 1) return `the ${named[0]} scope`;
  return `the ${named.slice(0, -1).join(", ")} and ${named[named.length - 1]} scopes`;
}

/**
 * The notice's one line, the event summary (the inbox row's preview):
 * `Vault on /raft: your access request was approved by your owner at
 * 2026-11-25 08:50Z. You can use it now; check with: raft integration list`.
 */
export function formatAppAccessNoticeSummary(notice: AppAccessAgentNotice): string {
  const head = `${notice.integration.name} on /${notice.server.slug}:`;
  const who = notice.by === "your_owner" ? "your owner" : "an owner/admin";
  const at = minuteUtc(notice.at);
  switch (notice.change) {
    case "request_approved":
      return `${head} your access request was approved by ${who} at ${at}. You can use it now; check with: raft integration list`;
    case "request_denied":
      return `${head} your access request was denied by ${who} at ${at}. You have no access to it. ${ASK_FOR_IT}`;
    case "more_access_denied":
      return `${head} your request for ${askedFor(notice.scopes)} was denied by ${who} at ${at}. The access you already had is unchanged. ${ASK_FOR_MORE}`;
    case "turned_off":
      return `${head} ${who} turned off your access at ${at}. Calls to it now fail. ${ASK_FOR_IT}`;
  }
}
