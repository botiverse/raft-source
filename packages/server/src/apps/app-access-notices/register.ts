// The App access notices app as core knows it (first-party app mechanism
// §一): its one registration, which core's registry (apps/firstPartyApps.ts,
// the only core file that imports it) collects at startup. It owns no object
// and no table: it tells an agent of a person's change to its own access to
// an App, the access being core's. Everything core does for it comes from
// here: `system.app-access-notices` and its notices' schema, kind and
// delivery guard, and the access changes core tells it of (notices.ts).
//
// Only functions core calls later, and constants from shared: nothing below
// reads another module of this app while it is loaded (core's registry is
// part of an import cycle through this file).
import { APP_ACCESS_NOTICE_KIND, APP_ACCESS_NOTICES_FEATURE_FLAG_KEY, appAccessAgentNoticeSchema } from "@botiverse/raft-shared";
import type { FirstPartyApp } from "../../platform/apps";
import { appAccessNoticeDeliveryVerdicts, noticeAgentAppAccessChanges } from "./notices";

export const appAccessNoticesApp: FirstPartyApp = {
  id: "app-access-notices",
  flag: APP_ACCESS_NOTICES_FEATURE_FLAG_KEY,
  // No objects of its own: a notice is about an agent's access to an App, core's.
  objectKinds: [],
  systemApp: "system.app-access-notices",
  agentNotice: {
    schema: appAccessAgentNoticeSchema,
    kinds: [APP_ACCESS_NOTICE_KIND],
    // An agent that is gone, no longer an ordinary agent, or whose server has the flag off gets nothing.
    deliverable: (events) => appAccessNoticeDeliveryVerdicts(events),
  },
  // Core tells it of people's changes to agents' access inside the change's transaction.
  agentAppAccess: { changed: (changes, context) => noticeAgentAppAccessChanges(changes, context) },
};
