/**
 * What an App's agent event carries beyond its text, and the notification
 * categories an App declares for them (#proj-apps:#101, the notification
 * center design v8 §2.2, §2.4, §2.7; docs/raft-app/agent-events.md).
 *
 * One place for the limits and the fixed values, so the server's intake
 * (POST /api/oauth/agent-events), its App update paths and later the CLI and
 * web read the same rules.
 */
import { foldAgentOneLineText } from "./agentMessageText";

/** `title`: what happened this time, one line. Longer is cut (never refused). */
export const APP_AGENT_EVENT_TITLE_MAX_CHARS = 80;
/** `object.title`: what the Topic is, one line. Longer is cut (never refused). */
export const APP_AGENT_EVENT_OBJECT_TITLE_MAX_CHARS = 80;
/** `body` (or `summary`): the details. Longer is refused, as `summary` always was. */
export const APP_AGENT_EVENT_BODY_MAX_CHARS = 2000;

/**
 * `relation`: what this one event does to the receiving agent (it opened
 * it, it was assigned, named or asked to review), not a standing relation
 * with the object. A fixed set: an App can't add its own (Sage da3a5d7f);
 * any other value is taken as no relation and the answer warns.
 */
export const APP_AGENT_EVENT_RELATIONS = ["author", "assignee", "mentioned", "review_requested"] as const;
export type AppAgentEventRelation = (typeof APP_AGENT_EVENT_RELATIONS)[number];

export function isAppAgentEventRelation(value: unknown): value is AppAgentEventRelation {
  return typeof value === "string" && (APP_AGENT_EVENT_RELATIONS as readonly string[]).includes(value);
}

/** `object.state`: only `closed` (the PR merged, the ticket closed). Raft keeps no "open" state. */
export const APP_AGENT_EVENT_OBJECT_STATES = ["closed"] as const;
export type AppAgentEventObjectState = (typeof APP_AGENT_EVENT_OBJECT_STATES)[number];

/**
 * One line of an App's text, folded (every line break a space) and cut to
 * `max` characters without splitting a surrogate pair. `truncated` says the
 * cut left something out; the reader marks it, the text itself carries no
 * ellipsis.
 */
export function cutAppAgentEventLine(text: string, max: number): { text: string; truncated: boolean } {
  const folded = foldAgentOneLineText(text);
  if (folded.length <= max) return { text: folded, truncated: false };
  let cut = max;
  const last = folded.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return { text: folded.slice(0, cut).trimEnd(), truncated: true };
}

/** At most this many categories per App, deprecated ones included (an id can't be removed). */
export const APP_NOTIFICATION_CATEGORIES_MAX = 16;
export const APP_NOTIFICATION_CATEGORY_ID_PATTERN = /^[a-z0-9_-]{1,32}$/;
export const APP_NOTIFICATION_CATEGORY_NAME_MAX_CHARS = 40;
export const APP_NOTIFICATION_CATEGORY_DESCRIPTION_MAX_CHARS = 120;

/**
 * A kind of notice an App sends (Stamp's `checks`, `reviews`, `merged`).
 * `inboxOnly`: its events only go into the inbox. A category can only ever
 * lower how often an agent is woken: there is no "always wake" (Sage
 * 0407d608). `deprecated`: no longer sent and not listed, but kept, so
 * an agent's mute of it still matches events that carry it (Tenny).
 */
export type AppNotificationCategory = {
  id: string;
  name: string;
  description: string;
  inboxOnly: boolean;
  deprecated: boolean;
};

const CATEGORY_KEYS = new Set(["id", "name", "description", "inboxOnly", "deprecated"]);
// Folded text keeps no line break; any other control character is refused.
const CONTROL_CHARACTER = /[\x00-\x1F\x7F]/;

/** A declaration Raft does not take; the message names the field at fault. */
export class AppNotificationCategoriesInvalidError extends Error {
  override readonly name = "AppNotificationCategoriesInvalidError";
}

function categoryText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new AppNotificationCategoriesInvalidError(`${field} is required`);
  const text = foldAgentOneLineText(value);
  if (!text) throw new AppNotificationCategoriesInvalidError(`${field} is required`);
  if (text.length > max) throw new AppNotificationCategoriesInvalidError(`${field} is too long: at most ${max} characters`);
  if (CONTROL_CHARACTER.test(text)) throw new AppNotificationCategoriesInvalidError(`${field} must not contain control characters`);
  return text;
}

function categoryFlag(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new AppNotificationCategoriesInvalidError(`${field} must be true or false`);
  return value;
}

/**
 * An App's `notificationCategories` as declared: `[{ id, name, description,
 * inboxOnly?, deprecated? }]`, at most APP_NOTIFICATION_CATEGORIES_MAX, ids
 * unique. `null` is none. Anything else is refused, an unknown key included
 * (so `alwaysWake` can't be declared and silently dropped).
 */
export function normalizeAppNotificationCategories(value: unknown): AppNotificationCategory[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new AppNotificationCategoriesInvalidError("notificationCategories must be a list of categories");
  if (value.length > APP_NOTIFICATION_CATEGORIES_MAX) {
    throw new AppNotificationCategoriesInvalidError(`notificationCategories has ${value.length} categories: at most ${APP_NOTIFICATION_CATEGORIES_MAX}, deprecated ones included`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const at = `notificationCategories[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new AppNotificationCategoriesInvalidError(`${at} must be an object with id, name and description`);
    }
    const record = entry as Record<string, unknown>;
    const unknown = Object.keys(record).filter((key) => !CATEGORY_KEYS.has(key));
    if (unknown.length > 0) {
      throw new AppNotificationCategoriesInvalidError(
        `${at} has a field Raft does not take (${unknown.map((key) => JSON.stringify(key)).join(", ")}): a category has id, name, description, and may be inboxOnly or deprecated; none can always wake`,
      );
    }
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!APP_NOTIFICATION_CATEGORY_ID_PATTERN.test(id)) {
      throw new AppNotificationCategoriesInvalidError(`${at}.id must be 1-32 characters: lowercase letters, digits, - and _`);
    }
    if (seen.has(id)) throw new AppNotificationCategoriesInvalidError(`${at}.id ${JSON.stringify(id)} is declared twice`);
    seen.add(id);
    return {
      id,
      name: categoryText(record.name, `${at}.name`, APP_NOTIFICATION_CATEGORY_NAME_MAX_CHARS),
      description: categoryText(record.description, `${at}.description`, APP_NOTIFICATION_CATEGORY_DESCRIPTION_MAX_CHARS),
      inboxOnly: categoryFlag(record.inboxOnly, `${at}.inboxOnly`),
      deprecated: categoryFlag(record.deprecated, `${at}.deprecated`),
    };
  });
}

/**
 * The ids a new declaration drops from the one in force. A declared id is
 * never removed, only marked `deprecated` (Tenny): an agent's mute of it must
 * keep matching the events that carry it.
 */
export function removedAppNotificationCategoryIds(
  before: readonly Pick<AppNotificationCategory, "id">[],
  after: readonly Pick<AppNotificationCategory, "id">[],
): string[] {
  const kept = new Set(after.map((category) => category.id));
  return before.map((category) => category.id).filter((id) => !kept.has(id));
}

/** The categories an App detail page lists: the deprecated ones are not. */
export function listedAppNotificationCategories(categories: readonly AppNotificationCategory[]): AppNotificationCategory[] {
  return categories.filter((category) => !category.deprecated);
}
