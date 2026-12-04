import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useIntl } from "react-intl";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Button,
  Drawer,
  DrawerActions,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  IconTile,
  RaftLogo,
} from "@botiverse/raft-ui";
import { useToastViewportFlowNotice } from "../toastViewportBottom";
import CloseButton from "../ui/CloseButton";
import { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import { parseMessageLink } from "../../utils/messageLinkLanding";
import { trackMobileDownloadClicked } from "../../analytics/appDownload";
import { MOBILE_DOWNLOAD_CHOOSER_PATH, mobileDownloadUrl } from "../../utils/mobileDownloadUrl";
import {
  hasAppMissingMarker,
  isIosUserAgent,
  openInAppUrl,
  withoutAppMissingMarker,
} from "../../utils/openInAppLink";
import { answerPageLandingOffer, isPageLandingOfferAnswered } from "../../utils/pageLanding";
import {
  openInAppLinkOf,
  reportOpenInAppDownload,
  reportOncePerOffer,
  reportOpenInAppMissing,
  reportOpenInAppOffered,
  reportOpenInAppOpen,
  reportOpenInAppStay,
} from "../../utils/openInAppTrace";
import type { OpenInAppContext } from "../../utils/openInAppTrace";
import { useAuthStore } from "../../store/authStore";
import ReportShown from "./ReportShown";
import { useOpenInAppRowSlot } from "./openInAppRowSlots";
import { OPEN_IN_APP_DISMISSED_KEY } from "./openInAppDismissed";

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(OPEN_IN_APP_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    window.sessionStorage.setItem(OPEN_IN_APP_DISMISSED_KEY, "1");
  } catch {
    // Storage blocked: the offer still goes away for this page.
  }
}

export interface OpenInAppOfferLanding {
  pathname: string;
  search: string;
}

export function OpenInAppOfferGate({ landing, signedOutHint }: { landing: OpenInAppOfferLanding; signedOutHint: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  // Answered before this mounted (on the sign-in page, before the workspace loaded): not offered twice.
  const [barDismissed, setBarDismissed] = useState(() => readDismissed() || isPageLandingOfferAnswered());
  const [sheetClosed, setSheetClosed] = useState(isPageLandingOfferAnswered);
  // The footer of the composer on screen, when the page has one.
  const slot = useOpenInAppRowSlot();

  // The marker is for this page only: a reload, Back or a copied address
  // must not say "not installed" again.
  const markerInAddress = hasAppMissingMarker(location.search);
  useEffect(() => {
    if (!markerInAddress) return;
    navigate(
      { pathname: location.pathname, search: withoutAppMissingMarker(location.search), hash: location.hash },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, markerInAddress, navigate]);

  // What the offer's events say about it (utils/openInAppTrace: kinds, never the address).
  const signedIn = useAuthStore((s) => s.user !== null);
  const link = openInAppLinkOf(landing.pathname, landing.search);
  const rowEvent = useMemo<OpenInAppContext>(() => ({ surface: "phone_row", link, signedIn }), [link, signedIn]);
  const sheetEvent = useMemo<OpenInAppContext>(() => ({ surface: "phone_sheet", link, signedIn }), [link, signedIn]);

  const dismissBar = useCallback(() => {
    writeDismissed();
    answerPageLandingOffer();
    setBarDismissed(true);
    reportOpenInAppStay(rowEvent);
  }, [rowEvent]);
  const closeSheet = useCallback(() => {
    writeDismissed();
    answerPageLandingOffer();
    setSheetClosed(true);
    reportOpenInAppStay(sheetEvent);
  }, [sheetEvent]);
  const openApp = useCallback(() => {
    answerPageLandingOffer();
    reportOpenInAppOpen(rowEvent);
  }, [rowEvent]);
  // The trace's step (slock.open_in_app) and the product event (app_download_clicked), both at the click.
  // The sheet says where its button goes, so the count cannot differ from the link.
  const downloadFromSheet = useCallback((target: SheetDownloadTarget) => {
    reportOpenInAppDownload(sheetEvent, "opening");
    trackMobileDownloadClicked("phone_sheet", target, "new_tab"); // the sheet's button opens beside this page
  }, [sheetEvent]);

  const appMissing = hasAppMissingMarker(landing.search);
  const href = openInAppUrl(landing.pathname, landing.search, window.location.host);
  const showsBar = !appMissing && !barDismissed && !!href;
  const showsSheet = appMissing && !sheetClosed;
  // Once per landed page each, when it first shows: the row offered, the sheet's "not installed"
  // (the row moves between the shell's strip and a composer's footer, mounting again).
  const [reportRowOffered] = useState(() => reportOncePerOffer(reportOpenInAppOffered));
  const [reportSheetMissing] = useState(() => reportOncePerOffer(reportOpenInAppMissing));
  const rowShown = useCallback(() => reportRowOffered(rowEvent), [reportRowOffered, rowEvent]);
  const sheetShown = useCallback(() => reportSheetMissing(sheetEvent), [reportSheetMissing, sheetEvent]);

  // Back with app=missing: the sheet takes the row's place.
  const bar = !showsBar || !href ? null : (
    <OpenInAppBar
      href={href}
      message={parseMessageLink(landing.pathname, landing.search) !== null}
      signedOutHint={signedOutHint && !signedIn}
      aboveComposer={slot !== null}
      onOpen={openApp}
      onDismiss={dismissBar}
    />
  );
  return (
    <>
      {bar && slot ? createPortal(bar, slot) : bar}
      {bar ? <ReportShown onShown={rowShown} /> : null}
      {showsSheet ? <AppMissingSheet onClose={closeSheet} onDownload={downloadFromSheet} /> : null}
      {showsSheet ? <ReportShown onShown={sheetShown} /> : null}
    </>
  );
}

/**
 * Hidden while the on-screen keyboard is up, with the class the tab bar hides
 * by (`data-soft-keyboard` on #root, utils/visualViewport.ts): the composer
 * keeps its room, and the row is back when the keyboard closes.
 */
const BAR_CLASS = "flex shrink-0 items-center gap-3 border-t border-line-seam bg-info-soft py-2 pl-4 pr-1.5 in-data-[soft-keyboard=open]:hidden";
/**
 * In the shell's bottom strip the tab bar, when the page has one, comes right
 * after the row and pads the home indicator's inset itself. Without it (and
 * from 768px up, where the tab bar never shows) the row is the last thing in
 * the window and pads that inset under its own 8px.
 */
const BAR_LAST_IN_WINDOW_CLASS = "[&:not(:has(~[data-slot=mobile-nav-root]))]:pb-[calc(--spacing(2)+env(safe-area-inset-bottom,0px))] md:pb-[calc(--spacing(2)+env(safe-area-inset-bottom,0px))]";

function OpenInAppBar({ href, message, signedOutHint, aboveComposer, onOpen, onDismiss }: {
  href: string;
  /** The landed address is a message link: the title alone, never the signed-out hint. Any other page has the title alone too (or the generic signed-out hint on SignInPage). */
  message: boolean;
  /** Shown on SignInPage for non-message landings: generic hint that the app may already be signed in (never reveals link/server existence). */
  signedOutHint: boolean;
  /** Drawn in a composer's footer; otherwise in the shell's bottom strip. */
  aboveComposer: boolean;
  /** Open was tapped: the row stays where it is (the system takes the link, or it comes back as "not installed"). */
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { formatMessage } = useIntl();
  const title = formatMessage({ id: "openInApp.bar.title" });
  const description = !message && signedOutHint ? formatMessage({ id: "openInApp.bar.signedOutHint" }) : null;
  // Above the tab bar a toast sits above the row, not over it (toastViewportBottom.ts).
  const noticeRef = useToastViewportFlowNotice();
  return (
    <div
      ref={aboveComposer ? undefined : noticeRef}
      className={aboveComposer ? BAR_CLASS : `${BAR_CLASS} ${BAR_LAST_IN_WINDOW_CLASS}`}
      data-testid="open-in-app-bar"
    >
      <IconTile size="sm" aria-hidden="true">
        <RaftLogo />
      </IconTile>
      <div className="min-w-0 flex-1">
        <p className="truncate text-callout font-semibold text-foreground">
          {title}
        </p>
        {description ? (
          <p className="truncate text-caption text-foreground-muted">
            {description}
          </p>
        ) : null}
      </div>
      <Button
        variant="default"
        size="md"
        nativeButton={false}
        role="link"
        render={<a href={href} aria-label={title} />}
        onClick={onOpen}
        data-testid="open-in-app-open"
      >
        {formatMessage({ id: "openInApp.bar.open" })}
      </Button>
      <CloseButton
        onClick={onDismiss}
        aria-label={formatMessage({ id: "openInApp.bar.dismiss" })}
        data-testid="open-in-app-dismiss"
      />
    </div>
  );
}

/** Where the sheet's button goes: the App Store on iOS, the /download page on Android. */
type SheetDownloadTarget = "ios" | "download_page";

function AppMissingSheet({ onClose, onDownload }: { onClose: () => void; onDownload: (target: SheetDownloadTarget) => void }) {
  const { formatMessage } = useIntl();
  const ios = isIosUserAgent(typeof navigator === "undefined" ? "" : navigator.userAgent);
  // iOS: the App Store through the download entry, as the download page does.
  // Android: the download page, which offers Google Play and the APK (phones
  // without Google Play). Both open beside this page, so the link stays.
  const downloadHref = ios ? mobileDownloadUrl("ios") : MOBILE_DOWNLOAD_CHOOSER_PATH;
  const downloadLabel = formatMessage({ id: "openInApp.missing.download" });
  // The target reported is the one the link above goes to.
  const handleDownload = useCallback(() => onDownload(ios ? "ios" : "download_page"), [onDownload, ios]);
  // Swiping the sheet away is Keep Using the Web.
  const handleOpenChange = useCallback((next: boolean) => {
    if (!next) onClose();
  }, [onClose]);

  return (
    <Drawer open onOpenChange={handleOpenChange}>
      <DrawerContent data-testid="open-in-app-missing">
        <DrawerHeader className="items-start">
          <IconTile size="lg" aria-hidden="true">
            <RaftLogo />
          </IconTile>
          <DrawerTitle>{formatMessage({ id: "openInApp.missing.title" })}</DrawerTitle>
        </DrawerHeader>
        <DrawerFooter>
          <DrawerActions>
            <Button
              variant="primary"
              size="lg"
              nativeButton={false}
              role="link"
              render={(
                <a
                  href={downloadHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={opensInNewTabAriaLabel(formatMessage, downloadLabel)}
                />
              )}
              onClick={handleDownload}
              data-testid="open-in-app-download"
            >
              {downloadLabel}
            </Button>
            <Button variant="ghost" size="lg" onClick={onClose} data-testid="open-in-app-stay">
              {formatMessage({ id: "openInApp.missing.stay" })}
            </Button>
          </DrawerActions>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
