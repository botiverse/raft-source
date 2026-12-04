// Worker v1: the artifacts and attachments a Worker was shown in its object
// (workerScope.ts `artifact_shown`, `attachment_shown`). An artifact's home is
// a top-level conversation, never the Worker's thread, so it is scoped by what
// the Worker saw instead: an artifact id (`pt_<uuid>`) or link in a message it
// was handed or read there, and the attachments of those messages.

import { parseArtifactId, parseArtifactRef } from "@botiverse/raft-shared";

const PT_ID = /\bpt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LINK = /https?:\/\/[^\s<>()"'`\]]+/gi;
/** A message page is walked this deep at most. */
const MAX_DEPTH = 12;

export interface ShownRefs {
  artifacts: Set<string>;
  attachments: Set<string>;
}

/** An artifact id as the shown set keeps it: `pt_<uuid>` in lower case; null for a title. */
export function shownArtifactKey(value: string): string | null {
  return parseArtifactId(value.trim())?.toLowerCase() ?? null;
}

function artifactsInText(value: string, into: Set<string>): void {
  for (const match of value.matchAll(PT_ID)) into.add(match[0].toLowerCase());
  for (const match of value.matchAll(LINK)) {
    const ref = parseArtifactRef(match[0].replace(/[.,;:!?]+$/, ""));
    if (ref.kind === "id") into.add(ref.id.toLowerCase());
  }
}

/** Adds what `value` (a message, a page of them, a JSON answer's text, a brief) shows. */
export function collectShown(value: unknown, into: ShownRefs, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (typeof value === "string") {
    artifactsInText(value, into.artifacts);
    return;
  }
  if (Array.isArray(value)) {
    for (const each of value) collectShown(each, into, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  const fields = value as Record<string, unknown>;
  if (Array.isArray(fields.attachments)) {
    for (const attachment of fields.attachments) {
      const id = attachment && typeof attachment === "object" ? (attachment as Record<string, unknown>).id : null;
      if (typeof id === "string" && id.trim()) into.attachments.add(id.trim().toLowerCase());
    }
  }
  for (const each of Object.values(fields)) collectShown(each, into, depth + 1);
}

/** What a JSON answer's text shows (nothing when it is not JSON). */
export function collectShownInResponse(responseText: string, into: ShownRefs): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return;
  }
  collectShown(parsed, into);
}
