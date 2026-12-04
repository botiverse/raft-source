import { useCallback, useEffect, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { Laptop } from "lucide-react";
import { Banner, BannerAction, BannerClose, BannerDescription, BannerTitle, Button, TextLink, helperText } from "@botiverse/raft-ui";
import { trackDesktopDownloadClicked } from "../../analytics/appDownload";
import type { MessageId } from "../../i18n/messages";
import { useAuthStore } from "../../store/authStore";
import { forgetLegacyLinkOpenChoice } from "../../store/linkOpenPreference";
import { DESKTOP_APP_OPENING_MS, desktopAppDeepLink, openInDesktopApp } from "../../utils/desktopAppLink";
import { desktopDownloadUrl } from "../../utils/desktopDownload";
import type { DesktopTarget } from "../../utils/desktopDownload";
import { openInAppLinkOf, reportOncePerOffer, reportOpenInAppDownload, reportOpenInAppOffered, reportOpenInAppOpen, reportOpenInAppStay } from "../../utils/openInAppTrace";
import type { OpenInAppContext } from "../../utils/openInAppTrace";
import ReportShown from "./ReportShown";
import { parseMessageLink } from "../../utils/messageLinkLanding";
import { answerPageLandingOffer, isPageLandingOfferAnswered } from "../../utils/pageLanding";
import { useDesktopDownloadView } from "../settings/DesktopDownloadOptions";
import Tooltip from "../ui/Tooltip";
import api from "../../api/client";

let desktopHintRead: Promise<boolean> | null = null;

function readDesktopAppHint(): Promise<boolean> {
  desktopHintRead ??= api
    .get<{ usedDesktopAppRecently?: unknown }>("/auth/me")
    .then(({ data }) => data?.usedDesktopAppRecently === true)
    .catch(() => false);
  return desktopHintRead;
}

/**
 * usedDesktopAppRecently from the profile the app loaded, else one read of
 * /auth/me (login and profile updates answer without it). Null until known,
 * so the banner doesn't change under the reader.
 */
function useDesktopAppHint(active: boolean): boolean | null {
  const fromProfile = useAuthStore((s) => s.user?.usedDesktopAppRecently === true);
  const [fetched, setFetched] = useState<boolean | null>(null);
  useEffect(() => {
    if (!active || fromProfile) return;
    let cancelled = false;
    void readDesktopAppHint().then((value) => {
      if (!cancelled) setFetched(value);
    });
    return () => {
      cancelled = true;
    };
  }, [active, fromProfile]);
  if (!active) return null;
  return fromProfile ? true : fetched;
}

/** What the banner knows about Raft Desktop here: the account used it lately, or nothing. */
type DesktopAppSign = "used" | "none";

/** Asking; then, after Open in Desktop App, saying so for a while; then gone. */
type DesktopAppOfferPhase = "offer" | "opening" | "done";

function initialPhase(): DesktopAppOfferPhase {
  return isPageLandingOfferAnswered() ? "done" : "offer";
}

export function DesktopAppLinkBannerGate({ pathname, search }: { pathname: string; search: string }) {
  const signedIn = useAuthStore((s) => s.user !== null);
  useEffect(forgetLegacyLinkOpenChoice, []);
  // Signed out there is no account to have a hint, and /auth/me is not asked.
  const hint = useDesktopAppHint(signedIn);
  const [phase, setPhase] = useState(initialPhase);
  const answer = useCallback((next: "opening" | "done") => {
    answerPageLandingOffer();
    setPhase(next);
  }, []);
  const close = useCallback(() => setPhase("done"), []);
  // What the offer's events say about it (utils/openInAppTrace: kinds, never the address).
  const link = openInAppLinkOf(pathname, search);
  const event = useMemo<OpenInAppContext>(() => ({ surface: "desktop_banner", link, signedIn }), [link, signedIn]);
  const offered = phase === "offer" && !(signedIn && hint === null);
  // Once for this offer, once it can be sent (openInAppTrace reportOncePerOffer: not lost on a cold start).
  const [reportOffered] = useState(() => reportOncePerOffer(reportOpenInAppOffered));
  const offerShown = useCallback(() => reportOffered(event), [reportOffered, event]);
  if (phase === "done") return null;
  if (phase === "opening") return <DesktopAppOpeningBanner event={event} onClose={close} />;
  if (!offered) return null;
  return (
    <>
      <DesktopAppLinkBannerView
        sign={hint ? "used" : "none"}
        message={parseMessageLink(pathname, search) !== null}
        deepLink={desktopAppDeepLink({ pathname, search })}
        event={event}
        onAnswer={answer}
      />
      <ReportShown onShown={offerShown} />
    </>
  );
}

/**
 * This computer's download, for someone with no sign of Raft Desktop, as one
 * sentence under the title's question: "Don't have it yet? Download for Mac".
 */
function DesktopAppDownload({ messageId, event }: { messageId: "desktopAppLink.banner.download" | "desktopAppLink.banner.nothingHappened"; event: OpenInAppContext }) {
  const { formatMessage, formatList } = useIntl();
  const { recommended } = useDesktopDownloadView();
  const phase = messageId === "desktopAppLink.banner.download" ? "offer" : "opening";
  // The trace's step (slock.open_in_app) and the product event (app_download_clicked), both at the click.
  const reportDownload = useCallback((target: DesktopTarget) => {
    reportOpenInAppDownload(event, phase);
    trackDesktopDownloadClicked("desktop_banner", target, "same_tab"); // a file download: the page stays
  }, [event, phase]);
  if (!recommended) return null;
  const builds: Array<{ target: DesktopTarget; labelId: MessageId }> = [recommended];
  if (recommended.intelHint) builds.push({ target: "mac-x64", labelId: "settings.desktopApp.download.macIntel" });
  const links = builds.map((build) => (
    <TextLink
      key={build.target}
      variant="strong"
      render={<a href={desktopDownloadUrl(build.target)} data-target={build.target} onClick={() => reportDownload(build.target)}>{formatMessage({ id: build.labelId })}</a>}
    />
  ));
  return (
    <BannerDescription data-testid="desktop-app-link-download">
      {helperText(formatMessage({ id: messageId }, { download: formatList(links, { type: "disjunction" }) }), { why: "recovery", about: "Raft Desktop" })}
    </BannerDescription>
  );
}

/**
 * After Open in Desktop App: what is happening, and what to do when it isn't.
 */
function DesktopAppOpeningBanner({ event, onClose }: { event: OpenInAppContext; onClose: () => void }) {
  const { formatMessage } = useIntl();
  useEffect(() => {
    const timer = window.setTimeout(onClose, DESKTOP_APP_OPENING_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onClose();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [onClose]);
  const closeLabel = formatMessage({ id: "common.close" });
  return (
    <div className="shrink-0 border-b border-line-seam" data-testid="desktop-app-link-banner" data-phase="opening">
      <Banner status="info" className="rounded-none ring-0">
        <Laptop aria-hidden="true" />
        <BannerTitle>{formatMessage({ id: "desktopAppLink.banner.opening" })}</BannerTitle>
        <DesktopAppDownload messageId="desktopAppLink.banner.nothingHappened" event={event} />
        <Tooltip content={closeLabel}>
          <BannerClose type="button" onClick={onClose} aria-label={closeLabel} data-testid="desktop-app-link-close" />
        </Tooltip>
      </Banner>
    </div>
  );
}

function DesktopAppLinkBannerView({
  sign,
  message,
  deepLink,
  event,
  onAnswer,
}: {
  sign: DesktopAppSign;
  /** The landed address is a message link; otherwise the title says "page". */
  message: boolean;
  deepLink: string;
  event: OpenInAppContext;
  /** Open in Desktop App: "opening". Continue on Web: "done". */
  onAnswer: (next: "opening" | "done") => void;
}) {
  const { formatMessage } = useIntl();

  const openApp = useCallback(() => {
    reportOpenInAppOpen(event);
    openInDesktopApp(deepLink);
    onAnswer("opening");
  }, [deepLink, event, onAnswer]);
  // For this link only: the next Raft link asks again.
  const stayOnWeb = useCallback(() => {
    reportOpenInAppStay(event);
    onAnswer("done");
  }, [event, onAnswer]);

  return (
    <div className="shrink-0 border-b border-line-seam" data-testid="desktop-app-link-banner">
      <Banner status="info" className="rounded-none ring-0">
        <Laptop aria-hidden="true" />
        <BannerTitle>{formatMessage({ id: message ? "desktopAppLink.banner.title" : "desktopAppLink.banner.titlePage" })}</BannerTitle>
        {sign === "none" ? <DesktopAppDownload messageId="desktopAppLink.banner.download" event={event} /> : null}
        <BannerAction>
          <Button variant="ghost" size="md" onClick={stayOnWeb} data-testid="desktop-app-link-stay">
            {formatMessage({ id: "desktopAppLink.banner.stay" })}
          </Button>
          <Button variant="default" size="md" onClick={openApp} data-testid="desktop-app-link-open">
            {formatMessage({ id: "desktopAppLink.banner.open" })}
          </Button>
        </BannerAction>
      </Banner>
    </div>
  );
}
