import type { ReactNode, RefObject } from "react";
import { Drawer, DrawerContent } from "@botiverse/raft-ui";

/**
 * Phone-only bottom sheet host for AssistantOtter: kept in its own lazy module
 * so desktop viewports never pull raft-ui Drawer into the startup bundle.
 */
export function AssistantOtterMobileSheet({
  open,
  onOpenChange,
  assistantName,
  buttonRef,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assistantName: string;
  buttonRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        aria-label={assistantName}
        finalFocus={buttonRef}
        className="[--drawer-content-height:82vh]"
        data-testid="assistant-otter-sheet"
      >
        {open ? children : null}
      </DrawerContent>
    </Drawer>
  );
}
