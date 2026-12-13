import api from "../api/client";
import { registerServerReset } from "../store/serverResetRegistry";
import { useServerStore } from "../store/serverStore";
import { noteMonthlyUploadQuota } from "../store/monthlyUploadQuotaStore";
import { readMonthlyUploadQuota } from "./monthlyUploadQuota";
import type { MonthlyUploadQuota } from "./monthlyUploadQuota";
import { ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS, withAttachmentUploadDeadline } from "./directAttachmentUpload";

/**
 * The single-file upload ceiling is server-owned.
 *
 * `packages/server/.env.example` states the contract plainly: the threshold is
 * server-owned and returned to Web/CLI; clients must not copy it. The server's
 * effective ceiling is `min(plan limit, 90 MiB transport safety margin)` while
 * direct upload is off, and the plan limit once it is on. When direct upload is
 * on, its advertised threshold is capped at that same legacy ceiling so every
 * file below the threshold remains valid on the fallback transport
 * (`getEffectiveAttachmentDirectUploadThresholdBytes` /
 * `getLegacyAttachmentFileSizeLimitBytes` / `getAttachmentFileSizeLimitBytes`).
 * A client that re-derives any part of that
 * drifts the moment either input moves — which is exactly how a Pro-plan
 * composer came to accept a file the server then refused, leaving the user with
 * a bare "Upload failed".
 *
 * So this module never computes a limit. It reports what the server said, or
 * reports that it does not know. There is deliberately no plan-derived
 * fallback, not even as a last resort: a locally invented ceiling is either too
 * high (silently accepts files the server rejects — the defect this replaces)
 * or too low (rejects files the plan paid for). An unknown ceiling blocks the
 * attachment instead, so the failure is visible and honest rather than a
 * fallback that is quietly wider than the real rule.
 */

/** The fields the composer needs; the capability body carries more. */
interface UploadCapabilityResponse {
  maxBytes: number;
  /** Absent from older servers, null on Pro. */
  monthlyUpload?: unknown;
}

/**
 * Whether the current server is on Free, read when files are picked. Only the
 * Free per-file limit is one an upgrade lifts (Pro's is the ceiling). Pro's
 * 200 MB assumes direct upload is available (ATTACHMENT_DIRECT_UPLOAD_ENABLED
 * plus direct-upload storage); without it the served limit stays at the 90 MiB
 * multipart cap.
 */
export function currentServerIsFree(): boolean {
  const { billing, current } = useServerStore.getState();
  return (billing?.plan || current?.plan || "free") === "free";
}

/**
 * What a selection is checked against: the single-file ceiling, and what is
 * left of a Free server's monthly quota (null where none applies, or the
 * server didn't say: the upload then finds out, as it did before).
 */
export interface AttachmentUploadLimits {
  maxBytes: number;
  monthlyUpload: MonthlyUploadQuota | null;
}

export interface AttachmentUploadLimitSource {
  get<T>(path: string, config?: Readonly<{ signal?: AbortSignal }>): Promise<{ data: T }>;
}

/**
 * Deliberately no cache of the resolved value.
 *
 * A cached ceiling must be invalidated on everything that can move it, and that
 * set is not closeable from the client. The plan can change on the same server
 * — `server:plan-updated` reaches `applyServerPatch`, which patches the store
 * without going through the reset registry — and the direct-upload threshold
 * can change server-side on a deploy with no client-visible event at all.
 * Enumerating invalidation triggers would leave the composer validating against
 * a stale server value: the same defect as computing the limit locally, only
 * sourced differently and harder to see, because whether it bites depends on
 * how long the tab has been open.
 *
 * So the ceiling is fetched per selection. Picking files is an occasional,
 * user-initiated action that already awaits this value before attaching, so the
 * cost is one small request at the moment it is about to matter.
 */
let inFlight: Promise<AttachmentUploadLimits | null> | null = null;

// One selection can ask more than once (multi-file, rapid re-pick); those share
// a single request. The window is milliseconds, so this coalesces requests
// rather than caching the value.
registerServerReset(() => {
  inFlight = null;
});

/**
 * Resolve the server's effective single-file ceiling in bytes and its monthly
 * quota, or `null` when the ceiling cannot be established. `null` means "do
 * not allow the upload" — never "substitute a local guess".
 */
export async function resolveAttachmentUploadLimits(
  source: AttachmentUploadLimitSource = api,
  /** `fresh`: a request of its own, not joining one in flight (that may hang until its deadline). */
  { fresh = false }: Readonly<{ fresh?: boolean }> = {},
): Promise<AttachmentUploadLimits | null> {
  if (fresh) return fetchLimits(source);
  inFlight ??= fetchLimits(source).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function fetchLimits(source: AttachmentUploadLimitSource): Promise<AttachmentUploadLimits | null> {
  const serverId = useServerStore.getState().current?.id;
  try {
    // Bounded (#triage:#545): an unanswered probe used to keep the selection
    // "validating" forever and queue every later pick behind it. Running out
    // of time is an unknown ceiling, like any other failed probe.
    const { data } = await withAttachmentUploadDeadline({
      phase: "capability",
      timeoutMs: ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS,
      run: ({ signal }) => source.get<UploadCapabilityResponse>("/attachments/upload-capabilities", { signal }),
    });
    // A non-positive or non-finite ceiling is not a usable rule; treat it as
    // unknown rather than letting it read as "everything is too large".
    if (!Number.isFinite(data?.maxBytes) || data.maxBytes <= 0) return null;
    const monthlyUpload = readMonthlyUploadQuota(data.monthlyUpload);
    // The upload entries' answer to "is this month used up?" (monthlyUploadQuotaStore).
    if (serverId) noteMonthlyUploadQuota(serverId, monthlyUpload);
    return { maxBytes: data.maxBytes, monthlyUpload };
  } catch {
    return null;
  }
}

export function resetAttachmentUploadLimitForTests(): void {
  inFlight = null;
}
