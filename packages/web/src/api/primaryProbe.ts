import api from "./client";
import { parseRetryAfterMs } from "./retryAfter";
import type { ServiceProbeResult } from "../store/serviceNotice";

/**
 * The service notice's probe (store/serviceNotice.ts, #proj-deploy:#50): one
 * small signed-in read. Session authentication checks the main database's
 * admission before anything else (#proj-deploy:#48), so it answers 503 for as
 * long as the database is down. Not an `/auth/` route: an access token that
 * expired during the outage is refreshed as for any read (the refresh needs
 * the database too), where an `/auth/` route would take the 401 as an answer.
 * Sent once: the client does not retry it (`_primaryProbe`).
 *
 * Signed out there is nothing to ask with (a request without a session is
 * refused before the database is reached, which says nothing about it): no
 * probe, and the notice goes with the next request that is answered.
 */
export const PRIMARY_PROBE_PATH = "/servers";

function signedIn(): boolean {
  try {
    return Boolean(localStorage.getItem("slock_access_token"));
  } catch {
    return false;
  }
}

export async function probePrimary(): Promise<ServiceProbeResult> {
  if (!signedIn()) return { kind: "no_answer" };
  try {
    await api.get(PRIMARY_PROBE_PATH, { _primaryProbe: true } as Parameters<typeof api.get>[1]);
    return { kind: "answered" };
  } catch (err) {
    const response = (err as { response?: { status?: number; headers?: unknown } }).response;
    if (!response) return { kind: "no_answer" };
    if (response.status === 503) return { kind: "unavailable", retryAfterMs: parseRetryAfterMs(response.headers) };
    return { kind: "answered" };
  }
}
