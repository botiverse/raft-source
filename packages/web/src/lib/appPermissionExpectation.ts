// Installing an app or approving its update sends back the login scopes and
// data groups the admin was shown; the server records them only while they
// still match the app's declaration. Send the set you displayed,
// and display the set you send: AppPermissionSetList renders it unfiltered
// (an update's review splits it into added and unchanged with
// appPermissionUpdateChange; together they are the set sent).
export type AppPermissionSet = {
  scopes: string[];
  groups: string[];
};

export function expectedAppPermissionsBody(scopes: readonly string[], groups: readonly string[]) {
  return { expected_scopes: [...scopes], expected_groups: [...groups] };
}

type ApiErrorShape = {
  response?: {
    status?: number;
    data?: { code?: unknown; current_scopes?: unknown; current_groups?: unknown };
  };
} | null;

function responseOf(error: unknown) {
  return (error as ApiErrorShape)?.response;
}

/** The app's scopes or groups changed after they were shown: reload, then let the admin confirm again. */
export function isAppPermissionsChangedError(error: unknown): boolean {
  const response = responseOf(error);
  return response?.status === 409 && response.data?.code === "APP_PERMISSIONS_CHANGED";
}

/**
 * The request carried no expected set: this page predates the check. Only a reload fixes it.
 * refusal-ok: EXPECTED_PERMISSIONS_REQUIRED (unlisted) only picks the "reload" line; the server's
 * sentence names request fields a person shouldn't read (needs server: a sentence for here).
 */
export function isExpectedPermissionsRequiredError(error: unknown): boolean {
  const response = responseOf(error);
  return response?.status === 400 && response.data?.code === "EXPECTED_PERMISSIONS_REQUIRED";
}

function stringList(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.every((value) => typeof value === "string") ? raw as string[] : null;
}

/**
 * The app's current set from an APP_PERMISSIONS_CHANGED response, so the page
 * can show what the next confirm would approve without a reload. Null when the
 * response doesn't carry it (the action card execute path, for one).
 */
export function appPermissionsChangedCurrentSet(error: unknown): AppPermissionSet | null {
  if (!isAppPermissionsChangedError(error)) return null;
  const data = responseOf(error)?.data;
  const scopes = stringList(data?.current_scopes);
  const groups = stringList(data?.current_groups);
  return scopes && groups ? { scopes, groups } : null;
}

// ── Card-button endpoint (RFC 076 §17, #wg-apps-ux:#16) ──────────────────

/**
 * `action_endpoint` on GET .../install/app-notifications: `current` the App's
 * card-button endpoint in force, `allowed` the one this Server allowed.
 * `endpoint_changed` (allowed, then the App changed it) is part of
 * `approval_required`, and Approve update re-allows `current`; the other
 * states are the card-buttons control's (turning buttons on the first time,
 * withdrawing).
 */
export type AppActionEndpointState = "not_applicable" | "not_allowed" | "allowed" | "endpoint_changed";
export type AppActionEndpoint = { current: string | null; allowed: string | null; state: AppActionEndpointState };

const ACTION_ENDPOINT_STATES = new Set<unknown>(["not_applicable", "not_allowed", "allowed", "endpoint_changed"]);

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** The API's `{ current, allowed, state }`, or null when absent (an older server) or malformed. */
export function readAppActionEndpoint(raw: unknown): AppActionEndpoint | null {
  if (!raw || typeof raw !== "object") return null;
  const { current, allowed, state } = raw as Record<string, unknown>;
  if (!ACTION_ENDPOINT_STATES.has(state)) return null;
  return { current: stringOrNull(current), allowed: stringOrNull(allowed), state: state as AppActionEndpointState };
}

/** The changed endpoint Approve update shows and re-allows: only while `endpoint_changed`. */
export function changedActionEndpoint(endpoint: AppActionEndpoint | null): { current: string; allowed: string | null } | null {
  return endpoint?.state === "endpoint_changed" && endpoint.current ? { current: endpoint.current, allowed: endpoint.allowed } : null;
}

/** Approve update adds this beside `expected_scopes` / `expected_groups`: the changed endpoint shown, exactly. */
export function expectedActionEndpointBody(shown: string | null | undefined) {
  return shown ? { expected_action_endpoint: shown } : {};
}

/**
 * Approve update's 409 APP_PERMISSIONS_CHANGED carries `current_action_endpoint`
 * (the same `{ current, allowed, state }`). Returns it when a changed endpoint
 * was shown and sent (`shown`) and the App has since changed it again: still
 * `endpoint_changed`, to another address, which the page then shows to
 * approve. Null otherwise (none shown, the endpoint removed or back to the
 * allowed one, or a change elsewhere in the set): the caller's
 * permissions-changed handling reads it all again.
 */
export function appActionEndpointChangedCurrent(error: unknown, shown: string | null): AppActionEndpoint | null {
  if (shown === null || !isAppPermissionsChangedError(error)) return null;
  const current = readAppActionEndpoint((responseOf(error)?.data as { current_action_endpoint?: unknown } | undefined)?.current_action_endpoint);
  const next = changedActionEndpoint(current)?.current;
  return next && next !== shown ? current : null;
}
