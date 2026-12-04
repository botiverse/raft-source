import { useCallback } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Drawer,
  DrawerActions,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  helperText,
} from "@botiverse/raft-ui";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { PHONE_MEDIA_QUERY } from "../ui/NarrowDialog";
import { useOverlayLayer } from "../ui/useOverlayLayer";

export function IosInstructionSheet({
  variant,
  onClose,
  onCopyLink,
}: {
  variant: "safari" | "other";
  onClose: () => void;
  onCopyLink: () => void;
}) {
  const { formatMessage } = useIntl();
  const isSafari = variant === "safari";
  // A phone sheet only: nothing on a wider window (it was md:hidden).
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  useOverlayLayer(phone);
  const handleOpenChange = useCallback((open: boolean) => { if (!open) onClose(); }, [onClose]);
  // Raft Design System › Drawer, the bottom sheet: the grab handle, the head
  // (17/22 title, × at its end), the body (a 15/20 ink-2 line, then the
  // steps), then full-width actions with one pink primary. Base UI traps focus, closes on Esc, a scrim
  // press or a swipe down, and gives focus back to the control that opened it.
  return (
    <Drawer open={phone} swipeDirection="down" onOpenChange={handleOpenChange}>
      <DrawerContent data-testid="pwa-install-sheet">
        {/* The head is one line, the title and ×; the line that was under it opens the body (Raft DS › Drawer). */}
        <DrawerHeader className="flex-row items-center justify-between gap-2">
          <DrawerTitle className="min-w-0">{formatMessage({ id: "pwa.install.addToYourHomeScreen" })}</DrawerTitle>
          <DrawerClose aria-label={formatMessage({ id: "pwa.install.closeInstructionsAria" })} />
        </DrawerHeader>

        <DrawerBody className="gap-3">
          {/* Outside Safari it can't be added: the line says the way there. In Safari the steps below say it all. */}
          {isSafari ? null : (
            <DrawerDescription>
              {helperText(formatMessage({ id: "pwa.install.openInSafariSettingsHint" }), { why: "recovery", about: "Home Screen app" })}
            </DrawerDescription>
          )}
          {isSafari ? (
            <div className="rounded-container border border-line-hairline bg-fill-muted p-2">
              <img
                src="/pwa/ios-add-to-home-screen-3step.svg"
                alt={formatMessage({ id: "pwa.install.threeStepsAlt" })}
                className="block w-full"
              />
            </div>
          ) : (
            // DS Banner (info): the cyan-soft wash, ink text, a hairline. Hand-rolled
            // because raft-ui's Banner announces itself as role="alert", and this
            // static note never did.
            <div className="rounded-container bg-info-soft px-3.5 py-3 text-callout text-foreground ring-1 ring-inset ring-line-hairline">
              {formatMessage({ id: "pwa.install.iosSafariOnly" })}
            </div>
          )}
        </DrawerBody>

        <DrawerFooter>
          <DrawerActions>
            {!isSafari && (
              <Button type="button" onClick={onCopyLink} size="lg" variant="primary">
                {formatMessage({ id: "pwa.install.copyLink" })}
              </Button>
            )}
            <DrawerClose render={<Button type="button" size="lg" variant={isSafari ? "primary" : "ghost"} />}>
              {isSafari
                ? formatMessage({ id: "pwa.install.gotIt" })
                : formatMessage({ id: "common.close" })}
            </DrawerClose>
          </DrawerActions>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
