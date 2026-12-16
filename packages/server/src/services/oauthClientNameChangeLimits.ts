import { RefusalError } from "../lib/refusal";
import { createFixedWindowCounter } from "./fixedWindowRateLimit";

// An App's name is its bot's display name on every Server it is installed on
// (appBotIdentitySync.ts), so an App can't change it without limit (v1.63.0
// security review, #proj-apps:#165). Spent once the new name is written (an
// edit refused before that spends nothing; one that fails after it still
// does), on the maker's paths (the web PATCH and the agent API); App Admin's SQL
// entries (human Botiverse owners and admins) don't spend it.

/** Name changes one App may make in a window. */
export const OAUTH_CLIENT_NAME_CHANGES_PER_APP_PER_DAY = 5;
/** The window: one day from the App's first name change in it. */
export const OAUTH_CLIENT_NAME_CHANGE_WINDOW_SECONDS = 24 * 60 * 60;

export const OAUTH_CLIENT_NAME_CHANGE_RATE_LIMITED_CODE = "APP_NAME_CHANGE_RATE_LIMITED";

const counter = createFixedWindowCounter();
let limitForTests: number | null = null;

// The pglite harness (Playwright shards share one server and one seeded
// owner) skips the budget unless a test sets it, as oauthClientKeyRenameLimits.ts does.
function dailyLimit(): number | null {
  if (limitForTests !== null) return limitForTests;
  if (process.env.DATABASE_URL?.startsWith("pglite")) return null;
  return OAUTH_CLIENT_NAME_CHANGES_PER_APP_PER_DAY;
}

/** Spends one unit of the App's daily name changes; past it, throws a 429 refusal (the caller's transaction undoes the change). */
export async function enforceOAuthClientNameChangeRate(appId: string, nowMs = Date.now()): Promise<void> {
  const limit = dailyLimit();
  if (limit === null) return;
  const admission = await counter.admit(`slock:oauth-client-name-change:app:${appId}`, limit, OAUTH_CLIENT_NAME_CHANGE_WINDOW_SECONDS, nowMs);
  if (admission.admitted) return;
  throw new RefusalError(429, {
    code: OAUTH_CLIENT_NAME_CHANGE_RATE_LIMITED_CODE,
    error: `This App has changed its name ${limit} times in a day, the most it can; wait before changing it again.`,
    retryAfterSeconds: admission.retryAfterSeconds,
  });
}

/** Tests only: a limit for this process (null: back to the default), with a fresh count. */
export function __setOAuthClientNameChangeLimitForTests(limit: number | null): void {
  limitForTests = limit;
  counter.clear();
}
