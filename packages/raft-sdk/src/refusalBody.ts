/** The most of a refusal body read, and how long the read may take; anything larger, slower or not JSON is not read. */
export const REFUSAL_BODY_MAX_BYTES = 8 * 1024;
export const REFUSAL_BODY_READ_MS = 2_000;

// Best effort: a fetch other than the platform's (node-fetch, cross-fetch)
// may give a body without cancel(), or one that throws.
async function releaseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // nothing to release
  }
}

/** `work`, or "stalled" once `ms` pass; the timer is always cleared. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | "stalled"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A timer, because a stalled refusal body must not keep the error from being thrown.
  const stalled = new Promise<"stalled">((resolve) => { timer = setTimeout(() => resolve("stalled"), ms); });
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A refusal's body when it is small JSON (a JSON content-type, at most
 * REFUSAL_BODY_MAX_BYTES, read within REFUSAL_BODY_READ_MS), else undefined
 * with the body released. A 5xx body is never read. Never throws.
 */
export async function smallJsonRefusalBody(response: Response): Promise<unknown> {
  const type = response.headers.get("content-type") ?? "";
  const length = Number(response.headers.get("content-length") ?? "0");
  if (response.status >= 500 || !/\bjson\b/i.test(type) || !(length <= REFUSAL_BODY_MAX_BYTES)) {
    await releaseBody(response);
    return undefined;
  }
  const reader = typeof response.body?.getReader === "function" ? response.body.getReader() : null;
  try {
    // A fetch without a stream body (node-fetch style): its json() is the only way in, still within the time limit.
    if (!reader) {
      const parsed = await within(response.json().catch(() => undefined), REFUSAL_BODY_READ_MS);
      return parsed === "stalled" ? undefined : parsed;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const deadline = Date.now() + REFUSAL_BODY_READ_MS;
    for (;;) {
      const next = await within(reader.read(), Math.max(0, deadline - Date.now()));
      if (next === "stalled") {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > REFUSAL_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
