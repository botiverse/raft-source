import { useMemo } from "react";

import { webPreviewUrl } from "./webPreviewStore";

/**
 * The address in the head: the host as the title, the rest (path, query,
 * hash) muted after it, each truncating on its own and both selectable, so
 * the address can be read and copied. The full address is the title's
 * tooltip. The frame's later navigation can't be read (another origin): this
 * is the address that was opened. In the desktop app's native view it is
 * the view's current address.
 */
export function useAddressParts(url: string): { host: string; rest: string } {
  return useMemo(() => {
    const parsed = webPreviewUrl(url);
    if (!parsed) return { host: url, rest: "" };
    const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    return { host: parsed.host, rest };
  }, [url]);
}
