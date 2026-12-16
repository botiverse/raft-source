import { useCallback } from "react";
import type { MouseEvent } from "react";
import type { ArtifactActor, ArtifactShownActor } from "@botiverse/raft-shared";

import { artifactShareHost } from "./artifactShareHost";

/** Whether this actor can be opened via the host's profile handler (has an id, is neither deleted nor system). */
export function isOpenableArtifactActor(
  actor: Pick<ArtifactShownActor, "type" | "id" | "gone"> | null | undefined,
): actor is Pick<ArtifactActor, "type" | "id"> & { gone?: undefined } {
  return Boolean(actor && actor.id && !actor.gone && (actor.type === "agent" || actor.type === "user"));
}

/**
 * Click handler opening an Artifact actor's profile card via `artifactShareHost().useOpenPerson()`,
 * or null when the host cannot open profiles, the actor is gone (`deleted`/`system`), or its id was
 * omitted (e.g. an outsider reading a public Artifact from another server).
 */
export function useOpenArtifactActor(
  actor: Pick<ArtifactShownActor, "type" | "id" | "gone"> | null | undefined,
  options?: { onOpened?: () => void; disabled?: boolean },
): ((event: MouseEvent<HTMLElement>) => void) | null {
  const openPerson = artifactShareHost().useOpenPerson();
  const disabled = options?.disabled === true;
  const onOpened = options?.onOpened;
  const openable = !disabled && openPerson !== null && isOpenableArtifactActor(actor);
  const actorType = openable ? actor.type : null;
  const actorId = openable ? actor.id : null;
  const handleClick = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!openPerson || !actorType || !actorId) return;
    event.stopPropagation();
    event.preventDefault();
    onOpened?.();
    openPerson({ type: actorType, id: actorId });
  }, [openPerson, actorType, actorId, onOpened]);
  return openable ? handleClick : null;
}
