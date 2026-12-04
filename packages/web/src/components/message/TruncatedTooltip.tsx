import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import Tooltip from "../ui/Tooltip";
import AttachmentTooltip, { ATTACHMENT_TOOLTIP_DELAY_MS } from "./attachmentTooltip";

/**
 * A one-line text that shows its full text in a tooltip only when it is cut
 * off (its scroll width is past its box): an attachment chip's filename, a
 * forward destination's long thread or task title. Measured on mount, on
 * resize and on hover, so a row that gets wider loses the tooltip again.
 * The tooltip is the attachment preset (white surface, 600ms delay) unless
 * `preset="plain"` asks for the app's ordinary Tooltip (a Computer's
 * description on the Computers page).
 */
interface TruncatedTooltipProps {
  content: ReactNode;
  className: string;
  /** The span's `data-message-affordance`, where the host names one. */
  affordance?: string;
  testId?: string;
  /** Which tooltip shows the full text: the attachment preset or the plain one. */
  preset?: "attachment" | "plain";
  /** Dense lists: skip mount layout measurement + ResizeObserver and measure lazily on hover. */
  measureOnHover?: boolean;
  children: ReactNode;
}

function HoverTruncatedTooltip({
  content,
  className,
  affordance,
  testId,
  preset = "attachment",
  children,
}: Omit<TruncatedTooltipProps, "measureOnHover">) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<{ truncated: boolean; defaultOpen: boolean }>({
    truncated: false,
    defaultOpen: false,
  });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const handleMouseEnter = useCallback(() => {
    clearTimer();
    const node = ref.current;
    const truncated = Boolean(node && node.scrollWidth > node.clientWidth + 1);
    if (!truncated) {
      setState((current) => (current.truncated || current.defaultOpen ? { truncated: false, defaultOpen: false } : current));
      return;
    }
    if (state.truncated) return;
    // Wait the standard hover delay before swapping in Base UI's Tooltip with
    // defaultOpen so first hover with a stationary pointer opens reliably.
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const liveNode = ref.current;
      if (liveNode && liveNode.scrollWidth > liveNode.clientWidth + 1) {
        setState({ truncated: true, defaultOpen: true });
      }
    }, ATTACHMENT_TOOLTIP_DELAY_MS);
  }, [clearTimer, state.truncated]);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setState((current) => (current.defaultOpen ? { ...current, defaultOpen: false } : current));
    }
  }, []);

  const text = (
    <span
      ref={ref}
      data-message-affordance={affordance}
      data-testid={testId}
      data-truncated={state.truncated ? "true" : undefined}
      className={className}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={clearTimer}
      onMouseDown={clearTimer}
    >
      {children}
    </span>
  );

  if (!state.truncated) return text;
  if (preset === "plain") {
    return <Tooltip defaultOpen={state.defaultOpen} onOpenChange={handleOpenChange} content={content}>{text}</Tooltip>;
  }
  return <AttachmentTooltip defaultOpen={state.defaultOpen} onOpenChange={handleOpenChange} content={content}>{text}</AttachmentTooltip>;
}

function EagerTruncatedTooltip({
  content,
  className,
  affordance,
  testId,
  preset = "attachment",
  children,
}: Omit<TruncatedTooltipProps, "measureOnHover">) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [isTruncated, setIsTruncated] = useState(false);

  const measure = useCallback(() => {
    const node = ref.current;
    setIsTruncated(Boolean(node && node.scrollWidth > node.clientWidth + 1));
  }, []);

  useEffect(() => {
    measure();
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measure]);

  const text = (
    <span
      ref={ref}
      data-message-affordance={affordance}
      data-testid={testId}
      data-truncated={isTruncated ? "true" : undefined}
      className={className}
      onMouseEnter={measure}
    >
      {children}
    </span>
  );

  if (!isTruncated) return text;
  if (preset === "plain") return <Tooltip content={content}>{text}</Tooltip>;
  return <AttachmentTooltip content={content}>{text}</AttachmentTooltip>;
}

export function TruncatedTooltip({ measureOnHover = false, ...props }: TruncatedTooltipProps) {
  if (measureOnHover) return <HoverTruncatedTooltip {...props} />;
  return <EagerTruncatedTooltip {...props} />;
}
