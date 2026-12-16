import { Component, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { SproutView } from "@sprout-build/react/view";
import type { SproutViewProps } from "@sprout-build/react/view";
import type { MessageUiMetadata } from "@botiverse/raft-shared";
import { webLinkProps } from "../../../features/webPreview/webLinkRouting";
import { useOptionalAppTheme } from "../../../hooks/useAppTheme";
import { MessageUiFrame } from "./MessageUiFrame";
import { MessageUiNotice } from "./MessageUiNotice";
import { heldMessageUiLink, markMessageUiLinks, messageUiViewFailed, openMessageUiLink, snapshotLinks } from "./messageUiLinks";
import { messageUiManifest, messageUiRegistry } from "./messageUiRegistry";

// A message's generated view (docs/contracts/message-gen-ui.md), under the
// message's text, in Raft's frame (MessageUiFrame). Sprout draws it: first
// from the snapshot the Server stored at send, with no sandbox; the sandbox
// (QuickJS, a further chunk) starts when the reader first interacts with the
// view. Phase 1 is local interaction only: nothing a reader does in a view
// leaves this page, so no shared state, no draft, no host action, no secret
// input and no imports are wired.

/** A view never grows past this; taller, it scrolls inside its box. */
const VIEW_MAX_HEIGHT = 480;

// The view's own colours follow the app's tokens, so a view that uses
// Sprout's `--sprout-*` variables is in Raft's ink on Raft's card in both modes.
const THEME_TOKENS = {
  fg: "var(--foreground)",
  fgMuted: "var(--foreground-muted)",
  bg: "var(--layer-card)",
  bgRaised: "var(--fill-muted)",
  border: "var(--line-hairline)",
  accent: "var(--info-strong)",
  accentFg: "var(--layer-card)",
  success: "var(--success-strong)",
  warning: "var(--warning-strong)",
  danger: "var(--danger-strong)",
  radius: "var(--radius-container)",
} as const;

// Sprout's own frame draws nothing here: Raft's frame is the border and the head.
const BARE_FRAME: CSSProperties = { border: 0, borderRadius: 0 };

// A link Sprout holds has no `href`, so it would not read as a link: it does here.
const HELD_LINK_CLASS = "[&_a[data-message-ui-link]]:cursor-pointer [&_a[data-message-ui-link]]:text-foreground-link [&_a[data-message-ui-link]]:underline";

// Sprout's rows for shared state (a pending stage, a conflict, a refused change): phase 1 has none, and its
// default draws an empty band under the view.
const noHostChrome = () => null;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}
function readReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** Anything thrown while a view draws is the failed line, never the message row's (or the app's) error. */
class MessageUiBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render(): ReactNode {
    return this.state.failed ? <MessageUiNotice kind="failed" /> : this.props.children;
  }
}

export interface MessageUiBodyProps {
  messageId: string;
  metadata: MessageUiMetadata;
  /** The sending agent, as the message's header names it. */
  agentName: string;
  /** The person reading; null where nobody is signed in. */
  viewerId: string | null;
  /** How Sprout's sandbox is loaded; its own dynamic import of @sprout-build/core by default. A test's spy. */
  loadCore?: SproutViewProps["loadCore"];
}

function MessageUiView({ messageId, metadata, agentName, viewerId, loadCore }: MessageUiBodyProps) {
  const { formatMessage, locale } = useIntl();
  const appTheme = useOptionalAppTheme();
  const mode = appTheme?.resolvedMode === "dark" ? "dark" : "light";
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, readReducedMotion, () => false);
  const container = useRef<HTMLDivElement | null>(null);
  const lastClick = useRef<MouseEvent | null>(null);
  // Drawn from the stored snapshot until the sandbox sends its first frame.
  const fromSnapshot = useRef(true);
  const [failed, setFailed] = useState(false);

  // Sprout draws a stored snapshot only when it is bound to this message; the
  // Server made it before the message had an id.
  const snapshot = useMemo(
    () => ({ ...metadata.snapshot, messageId }) as NonNullable<SproutViewProps["initialSnapshot"]>,
    [metadata.snapshot, messageId],
  );
  const heldLinks = useMemo(() => snapshotLinks(metadata.snapshot.root), [metadata.snapshot]);
  // The reader: a member of the conversation, never the view's author (an agent).
  const actor = useMemo(
    () => ({ actorId: viewerId ?? "anonymous", isAuthor: false, isChannelMember: true, isAgent: false }),
    [viewerId],
  );
  const theme = useMemo(() => ({ mode, ...THEME_TOKENS }) as const, [mode]);

  const sync = useCallback(() => {
    const element = container.current;
    if (!element) return;
    if (messageUiViewFailed(element)) {
      setFailed(true);
      return;
    }
    markMessageUiLinks(element, fromSnapshot.current ? heldLinks : null);
  }, [heldLinks]);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ["href", "title"] });
    return () => observer.disconnect();
  }, [sync]);

  const onFrame = useCallback(() => {
    fromSnapshot.current = false;
  }, []);
  const onOpenLink = useCallback((url: string) => {
    openMessageUiLink(url, container.current, lastClick.current);
  }, []);
  const rememberClick = useCallback((event: MouseEvent) => {
    lastClick.current = event;
  }, []);
  // A link Sprout holds (no `href`, so Sprout leaves its click alone): Raft opens it.
  const openHeldLink = useCallback((event: MouseEvent | KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if ("key" in event ? event.key !== "Enter" : event.type === "auxclick" ? event.button !== 1 : event.button !== 0) return;
    const link = heldMessageUiLink(event.target);
    if (!link) return;
    event.preventDefault();
    openMessageUiLink(link.href, container.current, event);
  }, []);

  if (failed) return <MessageUiNotice kind="failed" />;
  return (
    <MessageUiFrame agentName={agentName} source={metadata.source}>
      {/* Raft's own element, marked as a content link's: what the link decision reads for a view's link. */}
      <div
        ref={container}
        className={HELD_LINK_CLASS}
        onClickCapture={rememberClick}
        onAuxClickCapture={rememberClick}
        onClick={openHeldLink}
        onAuxClick={openHeldLink}
        onKeyDown={openHeldLink}
        data-message-ui-view=""
        {...webLinkProps}
      >
        <SproutView
          messageId={messageId}
          source={metadata.source}
          initialSnapshot={snapshot}
          hydrateMode="on-interaction"
          components={messageUiRegistry}
          manifest={messageUiManifest}
          actor={actor}
          theme={theme}
          reducedMotion={reducedMotion}
          locale={locale.toLowerCase().startsWith("zh") ? "zh" : "en"}
          maxHeight={VIEW_MAX_HEIGHT}
          label={null}
          style={BARE_FRAME}
          sourceName={agentName}
          agentName={agentName}
          fallbackText={formatMessage({ id: "message.messageUi.failed" })}
          renderHostChrome={noHostChrome}
          onOpenLink={onOpenLink}
          onFrame={onFrame}
          loadCore={loadCore}
        />
      </div>
    </MessageUiFrame>
  );
}

export function MessageUiBody(props: MessageUiBodyProps) {
  return (
    // A new view (another message, or the same one sent again) starts from a clean boundary.
    <MessageUiBoundary key={`${props.messageId}:${props.metadata.sourceHash}`}>
      <MessageUiView {...props} />
    </MessageUiBoundary>
  );
}
