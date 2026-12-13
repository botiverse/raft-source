// A Marketplace listing's or installation's events and data groups come from
// the server as strings, and the server can be newer than the client: v1.39.0
// added `agent.removed`, Stamp declares it, and a client still on v1.38.3 had
// no label for it. Looked up blindly its message id was undefined,
// formatMessage threw, and opening the App (Apps → Discover → Stamp) took the
// whole page down to the root error boundary (#triage:#634). One this build
// has no label for is shown by its raw name.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider, createIntl } from "react-intl";
import { APP_NOTIFICATION_EVENT_GROUPS, APP_NOTIFICATION_GROUPS } from "@botiverse/raft-shared";
import type { AppNotificationEvent } from "@botiverse/raft-shared";
import { mergedMessages } from "../src/i18n/messages";
import { AppNotificationRequestSummary } from "../src/components/settings/AppNotificationsControls";
import { appNotificationEventLabel, permissionGroupLabel, toggleAppNotificationGroup } from "../src/components/settings/appNotificationSelection";

const messages = mergedMessages("en");
const { formatMessage } = createIntl({ locale: "en", messages });

function renderSummary(props: Parameters<typeof AppNotificationRequestSummary>[0]): string {
  return renderToStaticMarkup(createElement(IntlProvider, { locale: "en", messages },
    createElement(AppNotificationRequestSummary, props)));
}

test("a listing with an event newer than this build renders, naming it raw (Stamp on a v1.38.3 client)", () => {
  const html = renderSummary({
    groups: ["agent", "server"],
    events: ["agent.status_changed", "agent.profile_updated", "agent.runtime_changed", "agent.lifecycle_changed"],
  });
  assert.match(html, /agent\.lifecycle_changed/);
  assert.match(html, new RegExp(formatMessage({ id: "settings.connectedApps.appNotifications.event.agent_status_changed" })));
});

test("a pending revision with a group and event newer than this build renders, naming them raw", () => {
  const html = renderSummary({
    groups: ["server"],
    events: [],
    pendingGroups: ["server", "future_group"],
    pendingEvents: ["future.event"],
    reviewPending: true,
  });
  assert.match(html, /future_group/);
  assert.match(html, /future\.event/);
});

test("every event and group this build knows still reads as its label, not its raw name", () => {
  for (const event of Object.keys(APP_NOTIFICATION_EVENT_GROUPS)) {
    const label = appNotificationEventLabel(event, formatMessage);
    assert.ok(label && label !== event, `${event} has a label`);
  }
  for (const group of APP_NOTIFICATION_GROUPS) {
    const label = permissionGroupLabel(group, formatMessage);
    assert.ok(label && label !== group, `${group} has a label`);
  }
});

test("switching a group off keeps working with an event this build doesn't know", () => {
  const next = toggleAppNotificationGroup({ groups: ["agent", "server"], events: ["agent.status_changed", "future.event" as AppNotificationEvent] }, "agent", false);
  assert.deepEqual(next.groups, ["server"]);
  // The selection keeps only events this build knows (the server rejects any other).
  assert.deepEqual(next.events, []);
  const inherited = toggleAppNotificationGroup({ groups: ["agent"], events: ["constructor" as AppNotificationEvent] }, "agent", false);
  assert.deepEqual(inherited.groups, []);
});

test("inherited object keys are not labels", () => {
  assert.equal(appNotificationEventLabel("constructor", formatMessage), "constructor");
  assert.equal(permissionGroupLabel("toString", formatMessage), "toString");
});

test("bot_tasks reads as a write grant (its label alone), like agent_reminder_write; read groups say Read", () => {
  // #raft-feature-flag:#50: the App's Bot creating and updating tasks is a write, not "Read: Tasks".
  assert.equal(permissionGroupLabel("bot_tasks", formatMessage), formatMessage({ id: "settings.connectedApps.appNotifications.group.bot_tasks.label" }));
  assert.equal(permissionGroupLabel("agent_reminder_write", formatMessage), formatMessage({ id: "settings.connectedApps.appNotifications.group.agent_reminder_write.label" }));
  assert.notEqual(permissionGroupLabel("server", formatMessage), formatMessage({ id: "settings.connectedApps.appNotifications.group.server.label" }));
  assert.ok((APP_NOTIFICATION_GROUPS as readonly string[]).includes("bot_tasks"));
});
