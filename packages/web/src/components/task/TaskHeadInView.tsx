import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

/** The head as a timeline row, reporting whether any of it is on screen. A
 *  row the timeline has virtualized away is detached, which reads as out of
 *  view. Unmounting reports it back in view, so the bar never keeps a summary
 *  for a head that is no longer a row. */
export function TaskHeadInView({ onChange, children }: { onChange: (inView: boolean) => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) onChange(entry.isIntersecting);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      onChange(true);
    };
  }, [onChange]);
  return <div ref={ref} data-testid="task-conversation-head">{children}</div>;
}
