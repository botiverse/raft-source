import { Fragment } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { RuntimeUsageLine } from "./runtimeUsageText";

/**
 * The compact usage line, with a used-up window in the warning colour (as the
 * hover card's warning row) so the computer that cannot run stands out; the
 * rest keeps the surrounding muted colour. Each window is kept on one line, so
 * a line that wraps breaks between its parts, never inside "5h 30%"; only a
 * plan name wider than the row breaks inside itself (#proj-mobile:2786f208).
 */
export function RuntimeUsageLineText({ line }: { line: RuntimeUsageLine }) {
  const { formatMessage } = useIntl();
  if (line.windows.length === 0) return <>{line.text}</>;
  // Every window the line has, in its order; the catalog owns the separator between two.
  const parts = line.windows.map((part) => (part.limitReached
    ? <span key={part.text} className="whitespace-nowrap text-warning-strong" data-usage-limit-reached="">{part.text}</span>
    : <span key={part.text} className="whitespace-nowrap">{part.text}</span>));
  const windows = parts.slice(1).reduce<ReactNode>(
    (first, second, index) => formatMessage({ id: "machine.runtimeUsage.line.pair" }, { first: <Fragment key={`before-${index}`}>{first}</Fragment>, second }),
    parts[0],
  );
  return <>{formatMessage({ id: "machine.runtimeUsage.line.all" }, { plan: line.plan, windows: <Fragment key="windows">{windows}</Fragment> })}</>;
}
