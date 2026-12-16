/**
 * Step 1 of ending the grantless device login (#wg-device-auth:#1, msg
 * 34c7a34f): `POST /api/auth/device/authorize` without a `grant` is refused,
 * because it ends in a full user device session. Every current client asks
 * for a one-time grant instead: the CLI from 1.53.0 (#18103), Raft Computer
 * from 1.53.0 on every path (#18102; `login`/`attach` from 1.0.60, setup's
 * old-daemon move from 1.25.0, with a fallback to a session that 1.53.0
 * narrowed to servers without grants).
 *
 * The switch is the global flag DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY,
 * read through the 30 s global flag read cache (forgotten at once on a flag
 * change). Missing row: refuse (the default). A row answers as a global flag
 * does (evaluateGlobalFeatureFlag): kill switch on, `enabled` off or
 * `default_enabled` off turns the refusal off without a deploy, and grantless
 * logins work as before. A read that fails refuses too (an auth surface fails
 * closed).
 *
 * Each grantless authorize is counted on the request span, refused or let
 * through by the switch: GRANTLESS_REFUSED_TRACE_EVENT /
 * GRANTLESS_ALLOWED_TRACE_EVENT with grantlessAuthorizeTraceAttrs. No code,
 * token or device-code material is in either.
 */
import type { Request } from "express";
import type { TraceAttributes } from "@botiverse/raft-shared";
import { DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY } from "./featureFlagService";
import { requestClientAttrs } from "../middleware/requestObservability";
import { classifyRequesterUserAgent } from "../middleware/publicRequester";
import { sanitizeClientName } from "./deviceAuthService";
import type { RefusalInput } from "../lib/refusal";

/** One event per refused grantless authorize. */
export const GRANTLESS_REFUSED_TRACE_EVENT = "auth.device.grantless_refused";
/** One event per grantless authorize the switch lets through (refusal off). */
export const GRANTLESS_ALLOWED_TRACE_EVENT = "auth.device.grantless_allowed";

/**
 * 426, `device_login_upgrade_required`. What each old client shows (from
 * their code, PR body): Raft Computer up to 1.53.0 shows only the status
 * ("device authorize failed (HTTP 426)"), the CLI up to 1.0.64 and up to 1.52
 * only the code ("Device login failed (code: device_login_upgrade_required)."),
 * and neither retries. Not 404: Computers read a 404 as "device login is not
 * enabled on this server".
 */
export const GRANTLESS_REFUSAL_STATUS = 426;
export const GRANTLESS_REFUSAL: RefusalInput = {
  code: "device_login_upgrade_required",
  error: "This client signs in with a full user session, which this server no longer gives out: upgrade the Raft CLI to 1.53.0 or later and sign the agent in again, or upgrade Raft Computer to 1.53.0 or later.",
  suggestedNextAction: "Upgrade the Raft CLI to 1.53.0 or later, then run `raft agent login start --server <url>`. On Raft Computer, upgrade to 1.53.0 or later and run the same command again.",
};

let refusedForTests: boolean | null = null;

/** Tests: force the switch (true: refuse, false: let grantless through); null: read the flag. */
export function __setGrantlessDeviceLoginRefusedForTests(refused: boolean | null): void {
  refusedForTests = refused;
}

/** Whether a grantless device authorize is refused now. Missing flag or a failed read: refused. */
export async function isGrantlessDeviceLoginRefused(): Promise<boolean> {
  if (refusedForTests !== null) return refusedForTests;
  try {
    const [{ evaluateGlobalFeatureFlag }, { cachedGlobalFlagEvaluation }] = await Promise.all([
      import("./featureFlagService"),
      import("./featureFlagReadCache"),
    ]);
    const answer = await cachedGlobalFlagEvaluation(DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateGlobalFeatureFlag(DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY);
      return { enabled: evaluation.reason === "missing_flag" ? true : evaluation.enabled, variant: evaluation.variant ?? null };
    });
    return answer.enabled;
  } catch {
    return true;
  }
}

const USER_AGENT_PRODUCT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}(\/[A-Za-z0-9][A-Za-z0-9._+-]{0,23})?/;

/**
 * The User-Agent's first product token (`undici`, `node`, `curl/8.4.0`,
 * `Mozilla/5.0`), at most 64 characters, never the rest of the raw value
 * (spans keep no raw User-Agent); `other` when it doesn't start with one,
 * `none` when there is none.
 */
export function userAgentProduct(userAgent: string | undefined): string {
  const raw = userAgent?.trim();
  if (!raw) return "none";
  return USER_AGENT_PRODUCT.exec(raw)?.[0] ?? "other";
}

/**
 * Who asked, for the count: the client name it gave (one line, bounded), its
 * User-Agent product and class, and the client version it claims in its
 * headers (`client_version`, `client_computer_version`, `client_kind`; old
 * Computers and CLIs send none, so `client_version` is `unknown` for them).
 */
export function grantlessAuthorizeTraceAttrs(req: Request, clientName: string | null): TraceAttributes {
  const userAgent = req.get("user-agent") ?? undefined;
  const client = requestClientAttrs(req);
  return {
    client_name: sanitizeClientName(clientName) ?? "none",
    user_agent: userAgentProduct(userAgent),
    user_agent_class: classifyRequesterUserAgent(userAgent),
    client_version: typeof client.client_version === "string"
      ? client.client_version
      : typeof client.client_computer_version === "string" ? client.client_computer_version : "unknown",
    ...(typeof client.client_kind === "string" ? { client_kind: client.client_kind } : {}),
  };
}
