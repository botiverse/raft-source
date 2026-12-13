import { useCallback, useRef, useState } from "react";

/**
 * Asks for a fresh signed URL for an attachment whose source just failed to
 * load and puts it in the tile's `src`; true when the server gave one (it may
 * equal the failed URL: signed URLs are minted to the second).
 */
export type RefetchAttachmentImageSrc = (attachmentId: string) => Promise<boolean>;

/**
 * One fresh URL before the placeholder for an inline image whose source is a
 * signed attachment URL (#wg-apps-ux:#62).
 *
 * A signed URL's first load can fail (a bridged Slack/Feishu image that has no
 * thumbnail, a URL past its expiry still held in the session cache), and a
 * refresh of the page used to be the only way back. On the first error the tile
 * asks `refetch` for a fresh URL and keeps looking as it does while loading;
 * then the <img> loads again (remounted through `imgKey`, so an identical URL
 * is retried too). A second error, or no URL, shows the placeholder. Once per
 * mount: never a loop.
 *
 * - `failed`: show the placeholder instead of the <img>.
 * - `refetching`: the failed source is being replaced; draw what shows while
 *   loading, not the browser's broken-image glyph.
 */
export function useImageSrcRefetchOnce(
  attachmentId: string,
  src: string | null | undefined,
  refetch: RefetchAttachmentImageSrc | undefined,
) {
  const [errored, setErrored] = useState<{ src: string; status: "refetching" | "failed" } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const refetchSpent = useRef(false);
  const onError = useCallback(() => {
    if (!src) return;
    if (!refetch || refetchSpent.current) {
      setErrored({ src, status: "failed" });
      return;
    }
    refetchSpent.current = true;
    setErrored({ src, status: "refetching" });
    void refetch(attachmentId)
      .catch(() => false)
      .then((refetched) => {
        if (!refetched) {
          setErrored({ src, status: "failed" });
          return;
        }
        setErrored(null);
        setAttempt((current) => current + 1);
      });
  }, [attachmentId, src, refetch]);
  const current = errored && errored.src === src ? errored.status : null;
  return {
    failed: current === "failed",
    refetching: current === "refetching",
    imgKey: attempt,
    onError,
  };
}
