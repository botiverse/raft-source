// An open Artifact page kept up to date (core's `object:watch`, shared
// objectWatch.ts): who may watch an Artifact, and the pings after a change.
//
// - watchArtifact (the registration's `watch`, asked by core's socket for
//   the socket's person in its server): the Artifact `ref` names (its `pt_`
//   id or its short id, parseArtifactId) if they read it now, by the rule the
//   viewer's reads answer by (webCommon readableItemFor: the deployment's
//   Artifacts on, canViewArtifacts, itemReadable), and the parts they read:
//   `comments` only when the comment list would list them any
//   (apiCommon accessOf: an outsider of a public Artifact reads none), and
//   `version` always. Anything else: null, nothing joined.
// - announceArtifactChanged: after the commit of each change to what the
//   viewer shows (platform/objectWatch announceObjectChanged), beside the
//   `activity:changed` of the same commit where there is one:
//   `comments` for a comment written (web and agent API, a resolve's note
//   too), edited or deleted (web), a thread resolved or reopened, a review
//   submitted; `version` for a new version (publish.ts). No content: the page
//   reads the part again through its own checked reads.
// - forgetArtifactWatchers: after the commit that deleted an Artifact or
//   moved it to a smaller home (manage.ts), every socket leaves its rooms;
//   one whose person still reads it joins again when its page next watches.
import { parseArtifactId, type ArtifactAgentWorking, type ObjectChangedPart } from "@botiverse/raft-shared";
import type { AppWebReader } from "../../platform/apps";
import {
  announceObjectChanged,
  cancelAgentWorkingObject,
  clearAgentWorkingObject,
  confirmAgentWorkingObject,
  forgetObjectWatchers,
  prepareAgentWorkingObject,
  readAgentWorkingObject,
  type PreparedAgentObjectWorking,
} from "../../platform/objectWatch";
import { accessOf } from "./apiCommon";
import { ARTIFACT_OBJECT_KIND } from "./kinds";
import { ArtifactWebFailure, readableItemFor } from "./webCommon";

/** The Artifact `ref` names and the parts `reader` reads of it, or null when they can't read it now. */
export async function watchArtifact(reader: AppWebReader, ref: string): Promise<{ id: string; parts: ObjectChangedPart[] } | null> {
  const id = parseArtifactId(ref);
  if (id === null) return null;
  try {
    const item = await readableItemFor(reader, id);
    return { id: item.id, parts: accessOf(reader, item).comments ? ["comments", "version", "working", "followers"] : ["version"] };
  } catch (error) {
    // Its one 404 and the deployment's 403: not readable.
    if (error instanceof ArtifactWebFailure) return null;
    throw error;
  }
}

/** After the commit of a change to one part of the Artifact `itemId`: its watchers' ping. Never throws. */
export function announceArtifactChanged(itemId: string, part: ObjectChangedPart): void {
  announceObjectChanged(ARTIFACT_OBJECT_KIND, itemId, part);
}

/** Phase 1 (before pushing a wake notice): prepare a silent pending working mark for the author agent. Never throws. */
export async function prepareArtifactAuthorWorking(itemId: string, agentId: string): Promise<PreparedAgentObjectWorking> {
  return prepareAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId, agentId);
}

/** Phase 2a (push woke the author agent): confirm working and ping watchers (`working`) unless already cleared. Never throws. */
export async function confirmArtifactAuthorWorking(itemId: string, token: string): Promise<boolean> {
  return confirmAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId, token);
}

/** Phase 2b (push did not wake the author agent or threw): silently discard the owned pending mark with no ping. Never throws. */
export async function cancelArtifactAuthorWorking(itemId: string, prepared: PreparedAgentObjectWorking): Promise<boolean> {
  return cancelAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId, prepared);
}

/** Read whether the Artifact's author agent is currently working on its comments, or null. Never throws. */
export async function readArtifactAuthorWorking(itemId: string, authorAgentId: string): Promise<ArtifactAgentWorking | null> {
  const state = await readAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId);
  if (!state || state.agentId !== authorAgentId) return null;
  return { since: state.since, expiresAt: state.expiresAt };
}

/** Clear the author agent's working state on `itemId` (pings watchers only if it was active). Never throws. */
export async function clearArtifactAuthorWorking(itemId: string): Promise<void> {
  await clearAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId);
}

/** After the commit that deleted the Artifact `itemId` or narrowed its home: no socket watches it any more. Never throws. */
export function forgetArtifactWatchers(itemId: string): void {
  void clearAgentWorkingObject(ARTIFACT_OBJECT_KIND, itemId);
  forgetObjectWatchers(ARTIFACT_OBJECT_KIND, itemId);
}
