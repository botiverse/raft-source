import { cn } from "@botiverse/raft-ui/cn";
import type { ReactNode } from "react";

/**
 * An action inside an editor section (share link, publish request, client
 * secret, delete): what it does on the left, its button on the right, and
 * whatever it reveals (the share URL) underneath. Plain rows in the section,
 * not cards inside a card.
 */
export function ConnectedAppEditorActionRow({
  title,
  description,
  action,
  children,
  testId,
  wrapAction = false,
}: {
  title: ReactNode;
  description: ReactNode;
  /** Omitted when the row's controls live in its children (the share-link form). */
  action?: ReactNode;
  children?: ReactNode;
  testId?: string;
  /**
   * For a button whose label has no fixed length (it names an App): where the row can't hold it beside the text,
   * it takes the next line, still at the row's end, instead of squeezing the text.
   */
  wrapAction?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 [&+&]:mt-1" data-testid={testId}>
      <div className={cn("flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", wrapAction && "sm:flex-wrap")}>
        <div className={cn("min-w-0", wrapAction && "sm:flex-1 sm:basis-40")}>
          <div className="text-subhead font-semibold text-foreground">{title}</div>
          <div className="mt-0.5 text-footnote text-foreground-muted">{description}</div>
        </div>
        {action != null ? <div className={cn("flex shrink-0 flex-wrap gap-2", wrapAction && "max-w-full sm:ml-auto")}>{action}</div> : null}
      </div>
      {children}
    </div>
  );
}
