import "./helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup } from "@testing-library/react";

import { renderWithIntl } from "./helpers/intl";
import { ChannelKindIcon } from "../src/components/channel/channelKindIcon";

afterEach(cleanup);

// The icon answers "who can read what I write here" (raft-design channel.md,
// stdrc 2026-11-21, #proj-raft-ui:5609bab0): the glyph is the widest group
// (globe > Slack > people outside > members > server), and the corner lock
// appears only for a channel private in the server.
function draw(props: Parameters<typeof ChannelKindIcon>[0]) {
  const { container } = renderWithIntl(<ChannelKindIcon {...props} />);
  const svg = container.querySelector("svg");
  assert.ok(svg);
  return { glyph: [...svg.classList].find((c) => c.startsWith("lucide-")), filled: svg.getAttribute("fill") === "currentColor", text: container.textContent ?? "" };
}

test("the globe wins over Slack and people outside", () => {
  assert.equal(draw({ type: "channel", onPublicPage: true, slack: true, external: true }).glyph, "lucide-globe");
});

test("an external channel shows two people, with the lock only when it is private", () => {
  const open = draw({ type: "channel", external: true });
  assert.equal(open.glyph, "lucide-external-channel");
  assert.equal(open.filled, false, "plain users-round, no corner lock");
  assert.match(open.text, /External channel/);
  const joint = draw({ type: "joint", external: true });
  assert.equal(joint.filled, false);
  const closed = draw({ type: "private", external: true });
  assert.equal(closed.filled, true, "users-round with the corner lock");
  assert.match(closed.text, /Private external channel/);
});

test("a Slack channel has the corner lock only when it is private", () => {
  assert.match(draw({ type: "channel", slack: true, external: true }).text, /^Connected to Slack/);
  assert.match(draw({ type: "joint", slack: true }).text, /^Connected to Slack/);
  assert.match(draw({ type: "private", slack: true }).text, /Private channel connected to Slack/);
});
