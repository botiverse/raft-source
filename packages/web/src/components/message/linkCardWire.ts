import { z } from "zod";
import { linkCardToastSchema } from "@botiverse/raft-shared/src/appLinkPreview";
import { UUID } from "./linkCardOperationRecords";

// The answers of prepare, execute and status read as this client needs them, and
// the helpers that sort a failed request (split out of linkCardExecute.tsx).

export const OPERATION_STATES = ["sent", "accepted", "done", "refused", "failed_not_sent", "unknown", "needs_reconciliation", "resolved_manually"] as const;
export type LinkCardOperationState = typeof OPERATION_STATES[number];
export const TERMINAL: ReadonlySet<string> = new Set(["done", "refused", "failed_not_sent", "resolved_manually"]);

// ---------------------------------------------------------------------------
// Answers, read as this client needs them (unknown fields are ignored).

const uuid = z.string().regex(UUID);
const codePoints = (min: number, max: number) => z.string().refine((value) => {
  const length = [...value].length;
  return length >= min && length <= max;
});
/**
 * The description fields Raft's dialog shows (protocol §5.2), as plain text.
 * Raft already validated the whole description; the ids, `terms`, `target`
 * and the rest are dropped here and never drawn.
 */
export const descriptionSchema = z.object({
  title: codePoints(1, 120),
  body: codePoints(0, 500).optional(),
  fine_print: codePoints(0, 500).optional(),
  rows: z.array(z.object({ label: codePoints(1, 40), value: codePoints(1, 200) })).max(8).optional(),
  confirm_label: codePoints(1, 40),
  cancel_label: codePoints(1, 40),
});
export type LinkCardDescription = z.infer<typeof descriptionSchema>;
export const prepareAnswerSchema = z.union([
  z.object({ prepared_action_id: uuid, prepared_digest: z.string().regex(/^[0-9a-f]{64}$/), description: descriptionSchema }),
  z.object({ status: z.literal("refused") }),
]);
// The App's private result: present only when Raft's gates passed in this
// status, or in this execute that the App's answer finished (`execute.toast.v1`).
// An App result this client can't read is no App result: Raft's hint shows,
// and the rest of the answer still counts (Kirby, #13978 review W2).
const appResultSchema = z.object({ toast: linkCardToastSchema.optional() }).optional().catch(undefined);
export const executeAnswerSchema = z.union([
  z.object({ operation_id: uuid, state: z.enum(OPERATION_STATES), app_result: appResultSchema }),
  z.object({ state: z.literal("not_visible") }),
]);
export const receiptSchema = z.object({
  operation_id: uuid,
  state: z.enum(OPERATION_STATES),
  receipt_revision: z.number().int().min(0),
  app_result: appResultSchema,
});
export type Receipt = z.infer<typeof receiptSchema>;
export const statusAnswerSchema = z.union([receiptSchema, z.object({ operation_id: uuid, state: z.literal("not_visible") })]);
export const operationChangedSchema = z.object({ operation_id: uuid, receipt_revision: z.number().int().min(0) });

export const httpStatus = (error: unknown): number | undefined => {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" ? status : undefined;
};
export const errorBody = (error: unknown): Record<string, unknown> => {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  return data && typeof data === "object" ? data as Record<string, unknown> : {};
};
/** Seconds to wait from a 429: `retry_after`, else `Retry-After`; 1-3600. */
export function retryAfterSeconds(error: unknown): number {
  const fromBody = Number(errorBody(error).retry_after);
  const header = (error as { response?: { headers?: Record<string, unknown> } } | null)?.response?.headers?.["retry-after"];
  const seconds = Number.isFinite(fromBody) && fromBody > 0 ? fromBody : Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(3600, Math.ceil(seconds)) : 1;
}
/**
 * Whether an execute's answer was lost, so the same request goes again: no
 * answer, a server failure, or LOCK_TIMEOUT ("try again with the same
 * request", protocol §5.1). On a repeat, RATE_LIMITED may be Raft's recovery
 * budget, so that one waits and goes again too. Anything else is an answer.
 */
export function answerLost(error: unknown, repeat: boolean): boolean {
  const status = httpStatus(error);
  if (status === undefined || status >= 500) return true;
  const code = errorBody(error).code;
  return status === 429 && (code === "LOCK_TIMEOUT" || (repeat && code === "RATE_LIMITED"));
}

/**
 * The UI's language for the App calls behind prepare, execute and status: Raft
 * reads it from Accept-Language (protocol §5.0), and the browser's own may be
 * another. The `<html lang>` LocaleProvider sets.
 */
export function languageHeaders(): { headers: Record<string, string> } | undefined {
  const lang = globalThis.document?.documentElement.lang;
  return lang ? { headers: { "Accept-Language": lang } } : undefined;
}

/** hex(SHA-256(UTF-8(href))) (protocol §11); null where the browser has no WebCrypto. */
export async function linkCardUrlSha256(url: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(url));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}
