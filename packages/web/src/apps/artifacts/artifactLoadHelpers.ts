import { createContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ArtifactSource } from "./artifactApi";

/**
 * Who reads a file's text and bytes for what Raft draws itself (text, a csv, an image): the
 * signed-in source, unless what is around it gives its own. The public page does
 * (PublicArtifactDrawn): a visitor reads the signed-out file route, where the signed-in one
 * answers no one.
 */
export type ArtifactFileReader = Pick<ArtifactSource, "readText" | "readBytes">;
export const ArtifactFileReaderContext = createContext<ArtifactFileReader | null>(null);

/** Loads `load()` for `key`; null while it loads (a failed load stays null). */
export function useKeyedLoad<T>(key: string | null, load: () => Promise<T>): T | null {
  const [loaded, setLoaded] = useState<{ key: string; value: T } | null>(null);
  // The loader for the current key; the key alone decides when to reload.
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });
  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    void loadRef.current().then((value) => {
      if (!cancelled) setLoaded({ key, value });
    }, () => {});
    return () => { cancelled = true; };
  }, [key]);
  return loaded && loaded.key === key ? loaded.value : null;
}

/** Like useKeyedLoad, but a failure is `undefined` (null still means loading). */
export function useKeyedLoadWithError<T>(key: string, load: () => Promise<T>, enabled = true): T | null | undefined {
  const value = useKeyedLoad<{ ok: true; value: T } | { ok: false }>(enabled ? key : null, () => load().then(
    (v) => ({ ok: true as const, value: v }),
    () => ({ ok: false as const }),
  ));
  if (!value) return null;
  return value.ok ? value.value : undefined;
}
