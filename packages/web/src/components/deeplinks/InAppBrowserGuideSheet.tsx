import { useCallback } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Drawer,
  DrawerActions,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerPortal,
  DrawerTitle,
  IconTile,
  RaftLogo,
  Step,
  Steps,
  toast,
  helperText,
} from "@botiverse/raft-ui";
import { shareableWebUrl } from "../../utils/desktopShell";
import { copyTextToClipboard } from "../../utils/selectMarkdown";

function isIos(userAgent: string): boolean {
  return /iPhone|iPad|iPod/i.test(userAgent);
}

function isWeChat(userAgent: string): boolean {
  return /MicroMessenger/i.test(userAgent);
}

export function InAppBrowserGuideSheet({ onContinue }: { onContinue: () => void }) {
  const { formatMessage } = useIntl();
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const ios = isIos(userAgent);

  const copyLink = useCallback(async () => {
    try {
      await copyTextToClipboard(shareableWebUrl());
      toast.success(formatMessage({ id: "auth.openInBrowser.copied" }));
    } catch {
      toast.error(formatMessage({ id: "auth.openInBrowser.copyFailed" }));
    }
  }, [formatMessage]);
  const handleCopyClick = useCallback(() => {
    void copyLink();
  }, [copyLink]);
  // Swiping the sheet away or tapping the scrim is the same choice as
  // Continue: the page stays usable, the guide stays away this session.
  const handleOpenChange = useCallback((next: boolean) => {
    if (!next) onContinue();
  }, [onContinue]);

  return (
    <Drawer open onOpenChange={handleOpenChange}>
      <DrawerPortal>
        <MenuArrow />
      </DrawerPortal>
      <DrawerContent data-testid="in-app-browser-guide">
        <DrawerHeader className="items-start">
          <IconTile size="lg" aria-hidden="true">
            <RaftLogo />
          </IconTile>
          <DrawerTitle>
            {formatMessage({ id: ios ? "inAppBrowserGuide.titleIos" : "inAppBrowserGuide.titleAndroid" })}
          </DrawerTitle>
          <DrawerDescription>
            {helperText(formatMessage({ id: ios ? "inAppBrowserGuide.descriptionIos" : "inAppBrowserGuide.descriptionAndroid" }), { why: "recovery", about: "Raft app" })}
          </DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <Steps vertical current={1} aria-label={formatMessage({ id: "inAppBrowserGuide.stepsLabel" })}>
            <Step title={formatMessage({ id: "inAppBrowserGuide.stepMenu" })} />
            <Step
              status="process"
              title={formatMessage({ id: ios ? "inAppBrowserGuide.stepOpenSafari" : "inAppBrowserGuide.stepOpenBrowser" })}
            />
          </Steps>
        </DrawerBody>
        <DrawerFooter>
          <DrawerActions>
            <Button variant="primary" size="lg" onClick={handleCopyClick} data-testid="in-app-browser-guide-copy">
              {formatMessage({ id: "inAppBrowserGuide.copyLink" })}
            </Button>
            <Button variant="ghost" size="lg" onClick={onContinue} data-testid="in-app-browser-guide-continue">
              {formatMessage({ id: isWeChat(userAgent) ? "inAppBrowserGuide.continueInWeChat" : "inAppBrowserGuide.continueHere" })}
            </Button>
          </DrawerActions>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

/**
 * A dotted arrow on the scrim to the chat app's "···", which sits in the chat
 * app's own title bar above the web view: the arrowhead touches the top edge
 * of the viewport about 22px from the right. The line rises through the gap
 * between the page header's title and its icons, then runs along the very top,
 * so it never ends on (or crosses) a control of the page itself.
 */
function MenuArrow() {
  return (
    <svg
      aria-hidden="true"
      data-testid="in-app-browser-guide-arrow"
      className="pointer-events-none fixed right-0 top-0 z-app h-[170px] w-[200px] text-foreground-on-hud"
      viewBox="0 0 200 170"
      fill="none"
      stroke="currentColor"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M50 168 C 50 110, 54 40, 88 14 Q 108 5, 150 5 Q 176 5, 178 6" strokeDasharray="2 8" />
      <path d="M171 9 L178 1.5 L185 9" />
    </svg>
  );
}
