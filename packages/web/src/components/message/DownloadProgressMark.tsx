import { Spinner } from "@botiverse/raft-ui";
import type { DownloadProgress } from "../../utils/desktopDownloads";

// A running download's mark on the button that started it (#triage:#786, as Feishu's and Telegram's file cards): a
// ring that fills as the file arrives, with an × inside when a press cancels it. Until its size is known (or on a
// shell that doesn't tell progress) it stays the loading state's spinner: the Raft Design System draws no bar whose
// percentage can't be computed (components/progress.md, States). raft-ui has no ring yet, so it is drawn here, on the
// Progress tokens: the `fill-medium` track and the text's own color for what has arrived.


export function DownloadProgressMark({
  progress,
  size = 16,
  label,
}: {
  progress: DownloadProgress | null;
  /** The icon's size it stands in for. */
  size?: number;
  /** The spinner's accessible name (the ring is decorative: its button says what a press does). */
  label?: string;
}) {
  const fraction = progress?.fraction ?? null;
  // The download buttons' spinner as before this ring (xs): unchanged until a size is known.
  if (fraction === null) return <Spinner size="xs" aria-label={label} aria-hidden={label ? undefined : true} />;
  const stroke = 2;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const c = size / 2;
  const arm = size / 6;
  return (
    <span
      data-download-progress={Math.round(fraction * 100)}
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {/* Sized inline: the action recipes size every svg inside them (`[&_svg]:size-4`, the meta row's 10px). */}
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" focusable="false" style={{ width: size, height: size }}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} style={{ stroke: "var(--fill-medium)" }} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - fraction)}
          className="transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none"
        />
        {/* The × of a press that cancels, in the same box (a quarter turn leaves an × as it is). */}
        {progress?.cancellable ? (
          <path
            d={`M${c - arm} ${c - arm}L${c + arm} ${c + arm}M${c + arm} ${c - arm}L${c - arm} ${c + arm}`}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
          />
        ) : null}
      </svg>
    </span>
  );
}
