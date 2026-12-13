import { useCallback, useEffect, useRef, useState } from "react";
import { MCP_ACCOUNT_MODEL_FLAG_KEY, useServerFeatureFlag } from "../../../../store/serverFeatureFlags";
import { isMcpAccountModelOff } from "./mcpAccountModelApi";

/**
 * One read of the account model, as a surface decides what to draw from it:
 * - `off`: the Server flag is off (or not known yet), or the route answered 404 `managed_mcp_account_model_off`:
 *   draw the older UI, unchanged.
 * - `loading`, then `ready` with the answer, or `error` (a first read that failed; a failed re-read keeps the answer).
 */
export type McpModelRead<T> =
  | { mode: "off" }
  | { mode: "loading" }
  | { mode: "ready"; data: T }
  | { mode: "error"; error: unknown };

/** Whether the model's Server flag is on for the current server. */
export function useMcpAccountModelFlag(): boolean {
  return useServerFeatureFlag(MCP_ACCOUNT_MODEL_FLAG_KEY).enabled;
}

/**
 * Reads `fetcher` (memoised by the caller on what it reads) while the model's flag is on, again whenever `key`
 * changes, and on `reload`. An answer for an older
 * key (another App, another Agent) is dropped. `reload` resolves once the read it started settled.
 */
export function useMcpModelRead<T>(key: string, fetcher: () => Promise<T>): { read: McpModelRead<T>; reload: () => Promise<void> } {
  const flagOn = useMcpAccountModelFlag();
  const [state, setState] = useState<{ key: string; read: McpModelRead<T> } | null>(null);
  const generationRef = useRef(0);

  const run = useCallback(async (forKey: string) => {
    const generation = ++generationRef.current;
    try {
      const data = await fetcher();
      if (generation === generationRef.current) setState({ key: forKey, read: { mode: "ready", data } });
    } catch (error) {
      if (generation !== generationRef.current) return;
      if (isMcpAccountModelOff(error)) {
        setState({ key: forKey, read: { mode: "off" } });
        return;
      }
      // A failed re-read keeps what is on screen.
      setState((previous) => (previous && previous.key === forKey && previous.read.mode === "ready"
        ? previous
        : { key: forKey, read: { mode: "error", error } }));
    }
  }, [fetcher]);

  useEffect(() => {
    if (!flagOn) return undefined;
    void run(key);
    return () => { generationRef.current += 1; };
  }, [flagOn, key, run]);

  const reload = useCallback(() => (flagOn ? run(key) : Promise.resolve()), [flagOn, key, run]);
  const read: McpModelRead<T> = !flagOn ? { mode: "off" } : state && state.key === key ? state.read : { mode: "loading" };
  return { read, reload };
}
