/** A response header from axios' AxiosHeaders or a plain (test) object, unchanged; null when absent. */
export function responseHeader(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const getter = (headers as { get?: unknown }).get;
  const value = typeof getter === "function" ? (getter as (key: string) => unknown).call(headers, name) : (headers as Record<string, unknown>)[name];
  return typeof value === "string" && value !== "" ? value : null;
}
