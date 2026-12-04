import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";
import { BookOpenText, Download, Keyboard, UsersRound } from "lucide-react";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  Spinner,
  Status,
} from "@botiverse/raft-ui";
import { FeedbackIcon } from "@botiverse/ricons";
import { useServerStore } from "../../store/serverStore";
import type { Server } from "../../store/serverStore";
import { switchOrNavigateServer } from "../../host/serverViews";
import LeavingRaftMark from "../ui/LeavingRaftMark";
import { useJoinCommunityFlow } from "../../hooks/useJoinCommunityFlow";
import {
  CHINESE_COMMUNITY_PAGE_PATH,
  DEFAULT_COMMUNITY_SERVER_SLUG,
  shouldShowChineseCommunityEntry,
} from "../../utils/communityServers";
import { useShortcutBinding } from "../../features/shortcuts/useShortcutBinding";
import { useShortcutHelpStore } from "../../features/keyboard-shortcuts/shortcutHelpStore";

/**
 * The rail's Help & resources menu (LeftRail): documentation, keyboard
 * shortcuts, getting the app, feedback and the community. raft-ui's
 * DropdownMenu content: LeftRail owns the menu root and its trigger, and this
 * (loaded once the menu first opens) is what it shows.
 */
export function HelpMenu({
  servers,
  serverSlugOverride,
  side = "right",
  onClose,
  showMobileAppBadge,
  onMobileAppOpened,
  onOpenFeedback,
  onOpenMobileApp,
  keyboardShortcuts = false,
}: {
  servers: Server[];
  serverSlugOverride?: string;
  /** Where the menu opens from its trigger: beside the rail, or under the top bar. */
  side?: "right" | "bottom";
  onClose: () => void;
  showMobileAppBadge: boolean;
  onMobileAppOpened: () => void;
  onOpenFeedback?: () => void;
  onOpenMobileApp?: () => void;
  /** Offer Keyboard Shortcuts: only where the panel can open (a server page's MainLayout). */
  keyboardShortcuts?: boolean;
}) {
  const { formatMessage, locale } = useIntl();
  const helpShortcut = useShortcutBinding("open-help");
  const navigate = useNavigate();
  const storedServerSlug = useServerStore((state) => state.current?.slug ?? null);
  const serverSlug = serverSlugOverride ?? storedServerSlug;
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const communityJoinFlow = useJoinCommunityFlow({
    onJoined: () => {
      onCloseRef.current();
    },
    onError: (_error, _slug, message) => {
      onCloseRef.current();
      // Surfacing via alert matches the existing ServerSwitcherMenu join flow
      // until the app has one shared toast surface for low-frequency failures.
      // eslint-disable-next-line no-alert
      alert(message);
    },
  });
  const showChineseCommunityEntry = shouldShowChineseCommunityEntry(locale);

  const openDocumentation = useCallback(() => {
    onCloseRef.current();
    window.open("https://docs.raft.build", "_blank", "noopener,noreferrer");
  }, []);

  const openFeedback = useCallback(() => {
    if (!serverSlug) return;
    onCloseRef.current();
    if (onOpenFeedback) {
      onOpenFeedback();
      return;
    }
    navigate(`/s/${serverSlug}/settings/feedback`);
  }, [navigate, onOpenFeedback, serverSlug]);
  const openMobileApp = useCallback(() => {
    if (!serverSlug) return;
    // Mark seen on open, not on menu-open: the dot is announcing the mobile app,
    // and someone who opened Help to reach Feedback has not been told about it.
    onMobileAppOpened();
    onCloseRef.current();
    if (onOpenMobileApp) {
      onOpenMobileApp();
      return;
    }
    navigate(`/s/${serverSlug}/settings/about`);
  }, [navigate, onMobileAppOpened, onOpenMobileApp, serverSlug]);

  // The panel takes focus as it opens. The closing menu leaves it there:
  // Base UI hands focus back to the trigger only if it is still in the menu.
  const openKeyboardShortcuts = useCallback(() => {
    onCloseRef.current();
    useShortcutHelpStore.getState().openWithFocus();
  }, []);

  const { joinCommunity } = communityJoinFlow;
  const openCommunity = useCallback(async () => {
    if (showChineseCommunityEntry) {
      onCloseRef.current();
      navigate(`${CHINESE_COMMUNITY_PAGE_PATH}?from=help-menu`);
      return;
    }
    const joinedDefault = servers.find((candidate) => candidate.slug === DEFAULT_COMMUNITY_SERVER_SLUG);
    if (joinedDefault) {
      onCloseRef.current();
      switchOrNavigateServer({
        server: joinedDefault,
        currentServerId: useServerStore.getState().current?.id ?? null,
        navigateInPlace: () => navigate(`/s/${joinedDefault.slug}`),
      });
      return;
    }
    const outcome = await joinCommunity(DEFAULT_COMMUNITY_SERVER_SLUG);
    if (outcome.status === "agreement_required") onCloseRef.current();
  }, [joinCommunity, navigate, servers, showChineseCommunityEntry]);
  const handleCommunityClick = useCallback(() => {
    void openCommunity();
  }, [openCommunity]);

  return (
    <>
      {/* `min-w-80` keeps the menu as wide as it was (320px): a minimum, not a
          fixed width (raft-design dropdown-menu.md, Width). */}
      <DropdownMenuContent
        side={side}
        align="end"
        sideOffset={8}
        aria-label={formatMessage({ id: "layout.leftRail.helpMenuTitle" })}
        data-testid="left-rail-help-menu"
        className="min-w-80"
      >
        <DropdownMenuLabel>{formatMessage({ id: "layout.leftRail.helpMenuTitle" })}</DropdownMenuLabel>
        <DropdownMenuItem onClick={openDocumentation}>
          <BookOpenText aria-hidden="true" />
          {formatMessage({ id: "layout.leftRail.helpDocumentation" })}
          {/* ↗ where a shortcut goes, in the hint color (raft-design
              navigation.md "Links that leave Raft"); wrapped so the item's
              icon color doesn't reach it. */}
          <TrailingSlot>
            <LeavingRaftMark className="size-3.5 text-foreground-hint" />
          </TrailingSlot>
        </DropdownMenuItem>
        {keyboardShortcuts ? (
          <DropdownMenuItem
            aria-keyshortcuts={helpShortcut.ariaKeyShortcuts}
            onClick={openKeyboardShortcuts}
            data-testid="help-menu-keyboard-shortcuts"
          >
            <Keyboard aria-hidden="true" />
            {formatMessage({ id: "layout.leftRail.helpKeyboardShortcuts" })}
            {/* Raft DS › Kbd, Menus: a menu's shortcut is raft-ui's menu
                shortcut (a bare `sm` Kbd, no cap), a string written the
                platform's way: ⌘/ on a Mac, Ctrl+/ elsewhere. */}
            <DropdownMenuShortcut aria-hidden="true">{helpShortcut.menuText}</DropdownMenuShortcut>
          </DropdownMenuItem>
        ) : null}
        {/* Signpost only — the content lives in Settings so there is one host
            to keep current, not two that can drift. One row for every app
            (raft-design "Getting the app"): Settings → About puts this
            device's app first, the desktop build on the web, the phone
            apps inside the desktop app (Jasper, #proj-frontend:2f865f11). */}
        {serverSlug ? (
          <DropdownMenuItem onClick={openMobileApp} data-testid="help-menu-get-app">
            <Download aria-hidden="true" />
            {formatMessage({ id: "layout.leftRail.helpGetApp" })}
            {/* `lg` is the canonical dot; `sm` is compact-only, for parents
                that physically cannot fit 10×10. A menu row fits it easily —
                I reached for `sm` to make it feel less shouty, which is the
                priority axis the design system explicitly does not have. At
                4×4 it rendered as a speck that read as a rendering artefact
                rather than a signal (@wenyi, preview review). */}
            {showMobileAppBadge ? (
              <TrailingSlot>
                <Status
                  variant="accent"
                  className="shrink-0"
                  aria-hidden="true"
                  data-testid="help-menu-mobile-app-badge"
                />
              </TrailingSlot>
            ) : null}
          </DropdownMenuItem>
        ) : null}
        {serverSlug ? (
          <DropdownMenuItem onClick={openFeedback}>
            <FeedbackIcon aria-hidden="true" />
            {formatMessage({ id: "settings.about.feedbackTitle" })}
          </DropdownMenuItem>
        ) : null}
        {/* Joining the community keeps the menu open on its spinner until the
            join settles (the flow closes it), so the item doesn't close it. */}
        <DropdownMenuItem
          closeOnClick={false}
          onClick={handleCommunityClick}
          disabled={communityJoinFlow.joiningCommunitySlug !== null}
        >
          {communityJoinFlow.joiningCommunitySlug
            ? <Spinner size="sm" aria-hidden="true" aria-label={formatMessage({ id: "common.loadingLabel" })} />
            : <UsersRound aria-hidden="true" />}
          {communityJoinFlow.joiningCommunitySlug
            ? formatMessage({ id: "layout.leftRail.helpCommunityJoining" })
            : formatMessage({
                id: showChineseCommunityEntry
                  ? "layout.leftRail.helpChineseCommunity"
                  : "layout.leftRail.helpCommunity",
              })}
        </DropdownMenuItem>
      </DropdownMenuContent>
      {communityJoinFlow.agreementDialog}
    </>
  );
}

/** What follows an item's label (↗, the attention dot): at the item's end,
 *  outside the item's own icon styling. */
function TrailingSlot({ children }: { children: ReactNode }) {
  return <span className="ml-auto flex shrink-0 items-center">{children}</span>;
}
