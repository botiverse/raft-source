import { createFixedWindowCounter } from "./fixedWindowRateLimit";

// Budgets on the writes an App makes with its installation token
// (`/api/app-installation/*`, #proj-apps:#105). The read limiter
// (app.ts appInstallationReadLimiter) covers only the projection reads, so
// installation-token writes had only the per-IP auth limiter, which an App
// on several IPs (or many Apps behind one) does not bound per installation.
// Each class is a per-installation budget a minute, counted across replicas
// in Redis (fixedWindowRateLimit.ts; without Redis the one replica's memory).
// The credential is verified first, so an invalid token never spends a real
// installation's budget. First proposals, not load-tested: tune them here.

export type AppInstallationWriteBudgetClass = "agentReminderMessages";

/** One fixed window for every class: a minute. */
export const APP_INSTALLATION_WRITE_WINDOW_SECONDS = 60;

/** Requests per installation a minute. */
export const APP_INSTALLATION_WRITE_BUDGETS: Record<AppInstallationWriteBudgetClass, number> = {
  /**
   * POST /agent-reminder-messages (official Reminder app). Due reminders
   * bunch at round times across a Server's agents; well above the per-IP
   * auth limiter's 200 that bounded it so far on one replica.
   */
  agentReminderMessages: 600,
};

export const APP_INSTALLATION_WRITE_RATE_LIMITED_CODE = "app_installation_write_rate_limited";

export type AppInstallationWriteAdmission =
  | { admitted: true }
  | { admitted: false; budget: AppInstallationWriteBudgetClass; limit: number; retryAfterSeconds: number };

const counter = createFixedWindowCounter();
let budgetsForTests: Partial<Record<AppInstallationWriteBudgetClass, number>> | null = null;

// The pglite harness (Playwright shards share one server) skips the budgets
// unless a test sets them, as the agent API's write budgets do.
function limitOf(kind: AppInstallationWriteBudgetClass): number | null {
  if (budgetsForTests) return budgetsForTests[kind] ?? null;
  if (process.env.DATABASE_URL?.startsWith("pglite")) return null;
  return APP_INSTALLATION_WRITE_BUDGETS[kind];
}

/** Spends one request of the installation's budget for `kind`; refused past it with the seconds until the window resets. */
export async function admitAppInstallationWrite(
  kind: AppInstallationWriteBudgetClass,
  installationId: string,
  nowMs = Date.now(),
): Promise<AppInstallationWriteAdmission> {
  const limit = limitOf(kind);
  if (limit === null) return { admitted: true };
  const admission = await counter.admit(`slock:app-installation-write:${kind}:${installationId}`, limit, APP_INSTALLATION_WRITE_WINDOW_SECONDS, nowMs);
  if (admission.admitted) return { admitted: true };
  return { admitted: false, budget: kind, limit, retryAfterSeconds: Math.max(1, Math.ceil(admission.retryAfterSeconds)) };
}

/** The refusal for a write admitAppInstallationWrite did not admit: 429, with Retry-After (refuse() sets it from retryAfterSeconds). */
export function appInstallationWriteRefusal(admission: Extract<AppInstallationWriteAdmission, { admitted: false }>) {
  const seconds = admission.retryAfterSeconds;
  return {
    code: APP_INSTALLATION_WRITE_RATE_LIMITED_CODE,
    error: `This installation made too many writes of this kind: the limit is ${admission.limit} a minute. Retry in ${seconds} second${seconds === 1 ? "" : "s"}.`,
    retryAfterSeconds: seconds,
  };
}

/**
 * Tests only: enforce the listed classes (also in the pglite harness) at the
 * given limits; classes not listed are skipped. null restores the defaults.
 * Forgets the counts.
 */
export function __setAppInstallationWriteBudgetsForTests(budgets: Partial<Record<AppInstallationWriteBudgetClass, number>> | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("App installation write budget hooks are test-only");
  budgetsForTests = budgets;
  counter.clear();
}
