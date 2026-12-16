import type { ReactNode, SyntheticEvent } from "react";
import { TextLink, cn } from "@botiverse/raft-ui";
import { CommentEntryAuthor } from "@botiverse/raft-ui/wip";
import type { ArtifactShownActor } from "@botiverse/raft-shared";

import type { AvatarContext } from "../../components/ui/AvatarSlot";
import { ArtifactActorAvatar } from "./ArtifactActorParts";
import { useOpenArtifactActor } from "./useOpenArtifactActor";

function stopEventPropagation(event: SyntheticEvent): void {
  event.stopPropagation();
}

/**
 * A comment or review author's avatar and name as one clickable control (one tab stop, hovering either
 * underlines the name, clicking either opens the actor's profile card). Falls back to plain avatar +
 * `CommentEntryAuthor` when the actor cannot be opened.
 */
export function ArtifactActorTrigger({
  actor,
  context,
  children,
  className,
  authorClassName,
  onOpened,
  disabled = false,
}: {
  actor: Pick<ArtifactShownActor, "type" | "id" | "gone" | "avatarUrl" | "displayName">;
  context: AvatarContext;
  children: ReactNode;
  className?: string;
  authorClassName?: string;
  onOpened?: () => void;
  disabled?: boolean;
}) {
  const open = useOpenArtifactActor(actor, { onOpened, disabled });
  if (!open) {
    return (
      <>
        <ArtifactActorAvatar actor={actor} context={context} />
        <CommentEntryAuthor className={authorClassName}>{children}</CommentEntryAuthor>
      </>
    );
  }
  return (
    <TextLink
      variant="strong"
      onClick={open}
      className={cn(
        "group/actor inline-flex min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-start font-bold hover:no-underline",
        className,
      )}
      data-testid="artifact-actor-trigger"
      data-actor-type={actor.type}
      data-actor-id={actor.id}
    >
      <ArtifactActorAvatar actor={actor} context={context} />
      <CommentEntryAuthor className={cn("decoration-[1.5px] underline-offset-[3px] group-hover/actor:underline", authorClassName)}>
        {children}
      </CommentEntryAuthor>
    </TextLink>
  );
}

/**
 * An actor's name inline inside metadata or status text ("Remy · 2 hours ago", "Resolved by Remy",
 * "Remy settled it…", Artifact card meta line). Inherits surrounding typography and underlines on hover;
 * falls back to plain text when the actor cannot be opened.
 */
export function ArtifactActorInlineLink({
  actor,
  children,
  className,
  onOpened,
  disabled = false,
  inMenuItem = false,
  testId,
}: {
  actor: Pick<ArtifactShownActor, "type" | "id" | "gone"> | null | undefined;
  children: ReactNode;
  className?: string;
  onOpened?: () => void;
  disabled?: boolean;
  /** True inside a DropdownMenu item: renders non-button trigger and stops pointer events so clicking the name does not pick the item. */
  inMenuItem?: boolean;
  testId?: string;
}) {
  const open = useOpenArtifactActor(actor, { onOpened, disabled });
  if (!open) {
    return className || testId
      ? <span className={className} data-testid={testId}>{children}</span>
      : <>{children}</>;
  }
  return (
    <TextLink
      variant="muted"
      nativeButton={!inMenuItem}
      onClick={open}
      onPointerDown={inMenuItem ? stopEventPropagation : undefined}
      onMouseUp={inMenuItem ? stopEventPropagation : undefined}
      className={cn(
        "inline max-w-full cursor-pointer border-0 bg-transparent p-0 text-start font-[inherit] text-[inherit] leading-[inherit] text-inherit hover:text-foreground",
        className,
      )}
      data-testid={testId ?? "artifact-actor-link"}
      data-actor-type={actor?.type}
      data-actor-id={actor?.id}
    >
      {children}
    </TextLink>
  );
}
