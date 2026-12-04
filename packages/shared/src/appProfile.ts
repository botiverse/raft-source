/**
 * An App's developer-declared profile fields that people read on its detail
 * page: a privacy policy link, where to get help, and up to three example
 * requests ("Try asking"). Not prompt text: no agent's system prompt carries
 * them, so they take effect as saved, like the homepage URL. One validator for
 * every write path (the Web editor's create and PATCH, an agent's
 * `integration app update`); the server's CHECK constraints on oauth_clients
 * repeat the limits.
 */

/** At most this many example requests. */
export const APP_EXAMPLES_MAX_COUNT = 3;
/** Each example request, measured after trimming, in Unicode code points. */
export const APP_EXAMPLE_MAX_CODE_POINTS = 80;
/** A privacy policy or support address, in UTF-16 code units (as the URL is stored). */
export const APP_PROFILE_URL_MAX_LENGTH = 2000;

export type AppProfileField = "privacyPolicyUrl" | "supportUrl" | "examples";

/** What is wrong with a value, for a client to word it in its own language. */
export type AppProfileProblem =
  | "not_text"
  | "too_long"
  | "invalid_url"
  | "not_https"
  | "not_https_or_mailto"
  | "invalid_email"
  | "not_a_list"
  | "too_many"
  | "example_not_text"
  | "example_too_long"
  | "example_not_one_line"
  | "example_blank";

export class AppProfileValidationError extends Error {
  constructor(
    readonly field: AppProfileField,
    readonly problem: AppProfileProblem,
    message: string,
    /** For an example's problem: which one, counting from 1 among those not left empty. */
    readonly exampleNumber?: number,
  ) {
    super(message);
    this.name = "AppProfileValidationError";
  }
}

// C0 and C1 controls, DEL, and the Unicode line and paragraph separators: an example is one line.
const CONTROL_OR_LINE_BREAK = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
// A URL is stored as one token: no whitespace or control character anywhere (the URL parser would drop some silently).
const URL_DISALLOWED = /[\s\u0000-\u001F\u007F-\u009F]/;
// One plain address after mailto:, no headers (?subject=, ?cc=), no list, and no percent-escape (`a%2Cb@…` decodes to
// a list) or control character (NEL, U+0085, is not \s).
const MAILTO_PART = String.raw`[^\s@,;?<>()"\[\]\\%\u0000-\u001F\u007F-\u009F]+`;
// Something a reader can see: not only whitespace and format characters (zero-width space, joiners, direction marks).
const VISIBLE = /[^\s\p{Cf}]/u;
const MAILTO_ADDRESS = new RegExp(`^${MAILTO_PART}@${MAILTO_PART}\\.${MAILTO_PART}$`);

function refuseTooLong(field: AppProfileField, value: string, note = ""): void {
  if (value.length > APP_PROFILE_URL_MAX_LENGTH) {
    throw new AppProfileValidationError(field, "too_long", `${field} is ${value.length} characters long${note}; use an address of at most ${APP_PROFILE_URL_MAX_LENGTH}.`);
  }
}

function emptyToNull(field: AppProfileField, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new AppProfileValidationError(field, "not_text", `${field} must be text: an address, or empty to clear it.`);
  }
  const value = raw.trim();
  if (!value) return null;
  refuseTooLong(field, value);
  return value;
}

function httpsUrl(field: AppProfileField, value: string, example: string): string | null {
  if (URL_DISALLOWED.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || !url.hostname) {
    throw new AppProfileValidationError(field, "invalid_url", `${field} must not carry a user name or password; give the plain https:// address, like ${example}.`);
  }
  // What is stored is the normalized address: a trailing slash and percent-encoding (é is %C3%A9) can make it longer.
  refuseTooLong(field, url.href, " once encoded");
  return url.href;
}

/** The App's privacy policy: an https:// address, or null (none, or cleared with an empty value). */
export function normalizeAppPrivacyPolicyUrl(raw: unknown): string | null {
  const value = emptyToNull("privacyPolicyUrl", raw);
  if (value === null) return null;
  const url = httpsUrl("privacyPolicyUrl", value, "https://example.com/privacy");
  if (url === null) {
    throw new AppProfileValidationError("privacyPolicyUrl", "not_https", "privacyPolicyUrl must be a full https:// address, like https://example.com/privacy.");
  }
  return url;
}

/**
 * Where people get help with the App: an https:// address or one email
 * address as `mailto:name@example.com` (no subject or other headers), or null.
 * A bare email address is taken as its mailto: address.
 */
export function normalizeAppSupportUrl(raw: unknown): string | null {
  const value = emptyToNull("supportUrl", raw);
  if (value === null) return null;
  const bareEmail = !value.includes(":") && value.includes("@");
  if (bareEmail || /^mailto:/i.test(value)) {
    const address = bareEmail ? value : value.slice("mailto:".length);
    if (URL_DISALLOWED.test(address) || !MAILTO_ADDRESS.test(address)) {
      throw new AppProfileValidationError("supportUrl", "invalid_email", "supportUrl must name one email address, alone or after mailto:, with no subject or other part, like mailto:help@example.com.");
    }
    const mailto = `mailto:${address}`;
    refuseTooLong("supportUrl", mailto);
    return mailto;
  }
  const url = httpsUrl("supportUrl", value, "https://example.com/help");
  if (url === null) {
    throw new AppProfileValidationError("supportUrl", "not_https_or_mailto", "supportUrl must be a full https:// address or a mailto: address, like https://example.com/help or mailto:help@example.com.");
  }
  return url;
}

export function countAppExampleCharacters(value: string): number {
  return Array.from(value.trim()).length;
}

/**
 * Up to three short example requests, each one line of at most 80 characters.
 * Null clears them; empty entries are dropped (an editor's unused rows), so the
 * stored list never holds an empty example.
 */
export function normalizeAppExamples(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new AppProfileValidationError("examples", "not_a_list", `examples must be a list of up to ${APP_EXAMPLES_MAX_COUNT} short example requests, or an empty list to clear them.`);
  }
  const examples: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new AppProfileValidationError("examples", "example_not_text", `Each of examples must be text: one example request per entry, at most ${APP_EXAMPLES_MAX_COUNT}.`, examples.length + 1);
    }
    const value = item.trim();
    if (!value) continue;
    const number = examples.length + 1;
    if (!VISIBLE.test(value)) {
      throw new AppProfileValidationError("examples", "example_blank", `Example ${number} has no visible text; write the request, or leave the entry empty.`, number);
    }
    if (CONTROL_OR_LINE_BREAK.test(value)) {
      throw new AppProfileValidationError("examples", "example_not_one_line", `Example ${number} must be a single line without control characters; put each example request in its own entry.`, number);
    }
    const length = countAppExampleCharacters(value);
    if (length > APP_EXAMPLE_MAX_CODE_POINTS) {
      throw new AppProfileValidationError("examples", "example_too_long", `Example ${number} is ${length} characters long; shorten it to at most ${APP_EXAMPLE_MAX_CODE_POINTS}.`, number);
    }
    examples.push(value);
  }
  if (examples.length > APP_EXAMPLES_MAX_COUNT) {
    throw new AppProfileValidationError("examples", "too_many", `examples has ${examples.length} example requests; keep at most ${APP_EXAMPLES_MAX_COUNT}.`);
  }
  return examples;
}
