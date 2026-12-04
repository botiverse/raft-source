// The release note notices app as core knows it (first-party app mechanism
// §一): its one registration, which core's registry (apps/firstPartyApps.ts,
// the only core file that imports it) collects at startup. It owns no object
// and no table: it tells an agent that wrote an App's release note what
// Raft's App Admin decided about it, the note being core's. Everything core
// does for it comes from here: `system.release-note-notices`, its notices'
// schema, kind and delivery guard, and the decisions core tells it of
// (notices.ts).
//
// Only functions core calls later, and constants from shared: nothing below
// reads another module of this app while it is loaded (core's registry is
// part of an import cycle through this file).
import { APP_RELEASE_NOTES_FEATURE_FLAG_KEY, RELEASE_NOTE_REVIEW_NOTICE_KIND, releaseNoteReviewAgentNoticeSchema } from "@botiverse/raft-shared";
import type { FirstPartyApp } from "../../platform/apps";
import { noticeReleaseNoteReview, releaseNoteNoticeDeliveryVerdicts } from "./notices";

export const releaseNoteNoticesApp: FirstPartyApp = {
  id: "release-note-notices",
  // Release notes' own flag: on for the App's home Server, where its writers are.
  flag: APP_RELEASE_NOTES_FEATURE_FLAG_KEY,
  // No objects of its own: a note is core's (app_release_notes).
  objectKinds: [],
  systemApp: "system.release-note-notices",
  agentNotice: {
    schema: releaseNoteReviewAgentNoticeSchema,
    kinds: [RELEASE_NOTE_REVIEW_NOTICE_KIND],
    // An agent that is gone, no longer an ordinary agent, or whose server has the flag off gets nothing.
    deliverable: (events) => releaseNoteNoticeDeliveryVerdicts(events),
  },
  // Core's outbox worker tells it of App Admin's decisions on notes an agent wrote.
  releaseNoteReviews: { decided: (decision, context) => noticeReleaseNoteReview(decision, context) },
};
