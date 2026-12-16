import { isSingleScriptHandle } from "./handleScript";
import { handleConfusableKeys } from "./handleSkeleton";
import { NAME_MAX_LENGTH, NAME_MIN_LENGTH, NAME_REGEX } from "./nameRegex";

export { NAME_MIN_LENGTH, NAME_MAX_LENGTH };

/**
 * Who may not take a reserved handle: `everyone` (people and agents) or
 * `people` only.
 */
export type ReservedHandleScope = "everyone" | "people";

/**
 * Handles no NEW or RENAMED person or agent may take (an existing account
 * keeps its handle), compared by confusable key A (handleSkeleton.ts), so
 * `Adrnin` and `r00t` are refused as `admin` and `root` are. One list for
 * people and agents (#wg-rbac:#137 rule 2):
 * - everyone: mention keywords (`@all`, `@here`, ...), `dm:@reminders`, and
 *   platform names (`raft`, `system`, `official`, `staff`, `slack`, `external`).
 * - people only: role names. A person's handle is global and shown without
 *   context, so `@admin` reads as this server's administrator; an agent's is
 *   chosen in its server and shown with its kind and owner, so `security`
 *   describes its job.
 */
export const RESERVED_HANDLES: Readonly<Record<string, ReservedHandleScope>> = {
  all: "everyone",
  human: "everyone",
  humans: "everyone",
  agent: "everyone",
  agents: "everyone",
  here: "everyone",
  idle: "everyone",
  busy: "everyone",
  system: "everyone",
  // `dm:@reminders` names each agent's private reminder conversation.
  reminders: "everyone",
  raft: "everyone",
  official: "everyone",
  staff: "everyone",
  slack: "everyone",
  external: "everyone",
  admin: "people",
  administrator: "people",
  owner: "people",
  root: "people",
  support: "people",
  security: "people",
  moderator: "people",
};

/** Whose handle is being chosen: a person's (users.name) or an agent's (agents.name). */
export type HandlePrincipal = "person" | "agent";

let reservedHandleKeys: Map<string, ReservedHandleScope> | null = null;

/**
 * True when a person (or an agent) may not choose this handle: it imitates a
 * reserved name in that principal's scope. Compared by key A, and by key B
 * lowercased (skeleton first, then case), so a capital I standing in for l
 * (`officiaI`, `SIack`) is caught as well; a reserved name has no case of its
 * own, so the I/L false positive key B avoids between two handles does not
 * apply here.
 */
export function isReservedHandle(name: string, principal: HandlePrincipal): boolean {
  reservedHandleKeys ??= new Map(
    Object.entries(RESERVED_HANDLES).map(([reserved, scope]) => [handleConfusableKeys(reserved).a, scope]),
  );
  const keys = handleConfusableKeys(name);
  const scopes = [reservedHandleKeys.get(keys.a), reservedHandleKeys.get(keys.b.toLowerCase())];
  return scopes.some((scope) => scope === "everyone" || (scope === "people" && principal === "person"));
}

/** Validate a name and return an error message, or null if valid.
 *  Pass `minLength` to override the default minimum (e.g. 5 for user/server names). */
/**
 * Why a name is invalid, as data rather than an English sentence.
 *
 * `validateName` interpolates a label into an English frame, so a UI that
 * localizes only the label produces a MIXED-LANGUAGE string ("频道名称 is
 * required") -- worse than leaving it English. Localized surfaces take the
 * reason and format the whole sentence from their own catalog.
 */
export type NameValidationReason =
  | { code: "required" }
  | { code: "tooShort"; minLength: number }
  | { code: "tooLong"; maxLength: number }
  | { code: "pattern" }
  /** Letters from more than one script (UTS #39 Highly Restrictive); only handles are checked, see validateHandleReason. */
  | { code: "mixedScript" }
  /** A reserved handle or one confusable with it (isReservedHandle); `handle` is the name as given, lowercased. */
  | { code: "reserved"; handle: string }
  /**
   * Confusable with an existing handle in scope (handleSkeleton.ts): only the
   * server can tell. Says nothing about which handle, so it reveals no account
   * the chooser cannot see.
   */
  | { code: "confusable" };

export function validateNameReason(
  name: string,
  minLength = NAME_MIN_LENGTH,
): NameValidationReason | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return { code: "required" };
  if (trimmed.length < minLength) return { code: "tooShort", minLength };
  if (trimmed.length > NAME_MAX_LENGTH) return { code: "tooLong", maxLength: NAME_MAX_LENGTH };
  if (!NAME_REGEX.test(trimmed)) return { code: "pattern" };
  return null;
}

/** The English sentence for a name-validation reason, for server responses. */
function nameReasonSentence(reason: NameValidationReason, label: string): string {
  switch (reason.code) {
    case "required":
      return `${label} is required`;
    case "tooShort":
      return `${label} must be at least ${reason.minLength} characters`;
    case "tooLong":
      return `${label} must be at most ${reason.maxLength} characters`;
    case "pattern":
      return `${label} must start with a letter and can only contain letters, numbers, hyphens, and underscores`;
    case "mixedScript":
      return `${label} must use letters from one script only (Latin may be combined with Chinese, Japanese or Korean)`;
    case "reserved":
      return `${label} @${reason.handle} is reserved. Choose another name.`;
    case "confusable":
      return `${label} is too similar to an existing name. Choose another name.`;
  }
}

/**
 * English-sentence form, for server responses and unmigrated callers. Built on
 * validateNameReason so the two can never disagree about what is valid.
 */
export function validateName(name: string, label = "Name", minLength = NAME_MIN_LENGTH): string | null {
  const reason = validateNameReason(name, minLength);
  return reason ? nameReasonSentence(reason, label) : null;
}

/**
 * A NEW or RENAMED human or agent handle (users.name, agents.name): the name
 * rules plus one script per handle (handleScript.ts, UTS #39 Highly
 * Restrictive), so `@оwner` with a Cyrillic о cannot be registered beside
 * `@owner`. Channel and other names keep validateNameReason. Existing handles
 * are never rechecked: call this only where a handle is chosen.
 */
export function validateHandleReason(
  name: string,
  minLength = NAME_MIN_LENGTH,
): NameValidationReason | null {
  const reason = validateNameReason(name, minLength);
  if (reason) return reason;
  if (!isSingleScriptHandle(name.trim())) return { code: "mixedScript" };
  return null;
}

/** English-sentence form of validateHandleReason, for server responses. */
export function validateHandle(name: string, label = "Name", minLength = NAME_MIN_LENGTH): string | null {
  const reason = validateHandleReason(name, minLength);
  return reason ? nameReasonSentence(reason, label) : null;
}

/** English sentence for a reason, e.g. a server-side confusable refusal. */
export function nameValidationSentence(reason: NameValidationReason, label = "Name"): string {
  return nameReasonSentence(reason, label);
}

export function validateAgentNameReason(name: string): NameValidationReason | null {
  if (name.trim().length === 0) return { code: "required" };
  if (isReservedHandle(name, "agent")) {
    return { code: "reserved", handle: name.trim().replace(/^@/, "").toLowerCase() };
  }
  return validateHandleReason(name);
}

export function validateAgentName(name: string, label = "Agent name"): string | null {
  const reason = validateAgentNameReason(name);
  return reason ? nameReasonSentence(reason, label) : null;
}
