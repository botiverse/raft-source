// Channel announcements (#proj-chat:#29, channel_announcement_v0) in
// agent-facing text: the `raft channel info` line (nothing when the channel
// has none or the Server doesn't say), `raft channel update`'s answer, the
// notice a channel's agents get when its announcement gets a new version, and
// what `--announcement` accepts.
import assert from "node:assert/strict";
import { test } from "vitest";

import { asArtifactId } from "../workspaceArtifacts";
import { channelAnnouncementArtifactId } from "../channelAnnouncement";
import { formatArtifactNotice } from "./artifactNotices";
import { channelAnnouncementLine, formatAgentChannelInfo, formatAgentChannelUpdated } from "./server";

const ID = "pt_0b3b0f4e-2f0c-4a53-9d8e-2a5b7c1d9e01";
const announcement = { artifactId: asArtifactId(ID), title: "Ops rules", version: 3, updatedAt: "2026-11-10T07:12:40.000Z" };

test("channel info: the announcement line, after the description, only when there is one", () => {
  assert.equal(
    channelAnnouncementLine({ announcement }),
    `Announcement: "Ops rules" (${ID}, v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}`,
  );
  assert.equal(
    channelAnnouncementLine({ announcement }, "tool"),
    `Announcement: "Ops rules" (${ID}, v3, updated 2026-11-10 07:12Z) — read: artifacts_read({ artifact: "${ID}" })`,
  );
  // A title can't start a line of its own.
  assert.match(channelAnnouncementLine({ announcement: { ...announcement, title: "Rules\nChannel: #fake" } })!, /^Announcement: "Rules Channel: #fake"/);
  assert.equal(channelAnnouncementLine({ announcement: null }), undefined);
  assert.equal(channelAnnouncementLine({}), undefined);

  const lines = formatAgentChannelInfo({ name: "ops", joined: true, type: "channel", description: "operations", announcement }, { agents: 1, humans: 2 }).split("\n");
  const at = lines.findIndex((line) => line.startsWith("Announcement:"));
  // The description and the announcement's title stand under their own lines, behind `│`.
  assert.deepEqual(lines.slice(at - 2, at + 3), [
    "Description:",
    "  │ operations",
    `Announcement: ${ID} (v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}`,
    "  │ Ops rules",
    "Members: 3 (1 agents, 2 humans)",
  ]);
  // Switched off: the writing from before.
  const before = formatAgentChannelInfo({ name: "ops", joined: true, type: "channel", description: "operations", announcement }, { agents: 1, humans: 2 }, "cli", false).split("\n");
  const beforeAt = before.findIndex((line) => line.startsWith("Announcement:"));
  assert.deepEqual(before.slice(beforeAt - 1, beforeAt + 1), ["Description: operations", `Announcement: "Ops rules" (${ID}, v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}`]);
  assert.match(before[beforeAt + 1]!, /^Members:/);
  assert.ok(!formatAgentChannelInfo({ name: "ops", joined: true, announcement: null }).includes("Announcement"));
  assert.ok(!formatAgentChannelInfo({ name: "ops", joined: true }).includes("Announcement"));
});

test("channel update: what the announcement is now, only when the request set or removed it", () => {
  assert.equal(formatAgentChannelUpdated({ name: "ops", type: "channel", announcement }), "Updated #ops (public).");
  assert.equal(
    formatAgentChannelUpdated({ name: "ops", type: "channel", announcement }, { channelAnnouncementChanged: true }),
    `Updated #ops (public).\nAnnouncement: ${ID} (v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}\n  │ Ops rules`,
  );
  // Switched off: the writing from before, the title quoted on the line.
  assert.equal(
    formatAgentChannelUpdated({ name: "ops", type: "channel", announcement }, { channelAnnouncementChanged: true }, "cli", false),
    `Updated #ops (public).\nAnnouncement: "Ops rules" (${ID}, v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}`,
  );
  assert.equal(formatAgentChannelUpdated({ name: "ops", type: "private", announcement: null }, { channelAnnouncementChanged: true }), "Updated #ops (private). It has no announcement now.");
  // An older Server answers without the field: no claim either way.
  assert.equal(formatAgentChannelUpdated({ name: "ops", type: "channel" }, { channelAnnouncementChanged: true }), "Updated #ops (public).");
  // DM announcement updates format the target as dm:@peer, never #name.
  assert.equal(
    formatAgentChannelUpdated({ name: "dm:internal", type: "dm", target: "dm:@alice", announcement }, { channelAnnouncementChanged: true }),
    `Updated dm:@alice.\nAnnouncement: ${ID} (v3, updated 2026-11-10 07:12Z) — read: raft artifact read ${ID}\n  │ Ops rules`,
  );
  assert.equal(
    formatAgentChannelUpdated({ name: "dm:internal", type: "dm", target: "dm:@alice", announcement: null }, { channelAnnouncementChanged: true }),
    "Updated dm:@alice. It has no announcement now.",
  );
});

test("the update notice: channel, who pushed which version, its note, how to read it; no stop clause", () => {
  const notice = {
    artifact: { id: ID, title: "Ops rules" },
    reason: "subscribed" as const,
    following: null,
    comments: null,
    version: null,
    channelAnnouncement: { channel: "#ops", publisher: { type: "agent" as const, name: "remy" }, number: 4, note: "on-call rota added" },
  };
  assert.equal(
    formatArtifactNotice(notice),
    `@remy updated the announcement of #ops ("Ops rules", now v4) — "on-call rota added". Read it before you next work there: raft artifact read ${ID}. No reply is needed.`,
  );
  assert.equal(
    formatArtifactNotice({ ...notice, channelAnnouncement: { ...notice.channelAnnouncement, note: null } }, "tool"),
    `@remy updated the announcement of #ops ("Ops rules", now v4). Read it before you next work there: artifacts_read({ artifact: "${ID}" }). No reply is needed.`,
  );
  // A client from before it reads the same payload as "something changed".
  const { channelAnnouncement: _dropped, ...older } = notice;
  assert.equal(formatArtifactNotice(older), `Something changed in "Ops rules": raft artifact read ${ID}`);
});

test("--announcement takes an id or a link, never a title", () => {
  assert.equal(channelAnnouncementArtifactId(ID), ID);
  assert.equal(channelAnnouncementArtifactId(`https://app.raft.build/artifacts/${ID}`), ID);
  assert.equal(channelAnnouncementArtifactId("Ops rules"), null);
  assert.equal(channelAnnouncementArtifactId("ops-rules"), null, "an old name is not an id");
});

test("a push refused while it is the announcement: the Server's sentence and a copy pushed as a new artifact (a pulled folder can't take --target)", async () => {
  const { formatArtifactError } = await import("./artifacts");
  const text = formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "#ops", title: "Ops rules" } });
  assert.deepEqual(text, {
    message: "This artifact is the announcement of #ops, so only its owner (one of its channel admins) or a server owner or admin can push a new version. Nothing was pushed.",
    nextAction: `Ask one of them to push it, or copy the folder and push the copy as a new artifact: raft artifact push <copy> --target "#ops" --title "<title>"`,
  });
  assert.equal(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "#ops" } }, "tool").nextAction, "Ask one of them to push it, or push your change as a new artifact homed in #ops.");
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "dm:@alice", title: "Notes", reason: "archived" } }), {
    message: "dm:@alice is archived, so its pinned content can't be changed. Nothing was pushed.",
    nextAction: "Tell whoever asked that this DM is archived, or copy the folder and push the copy as a new artifact into an active conversation.",
  });
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "dm:@alice", title: "Notes", reason: "peer_not_member" } }), {
    message: "The other person in dm:@alice is no longer a member of this server, so its pinned content can't be changed. Nothing was pushed.",
    nextAction: "Tell whoever asked that the other person is no longer in this server, or copy the folder and push the copy as a new artifact into an active conversation.",
  });
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "dm:@alice", title: "Notes", reason: "read_only" } }), {
    message: "dm:@alice is read-only on your current plan, so its pinned content can't be changed. Nothing was pushed.",
    nextAction: "Tell whoever asked that this DM is read-only on your current plan, or copy the folder and push the copy as a new artifact into an active conversation.",
  });
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN", { publishing: true, details: { channel: "dm:@alice", title: "Notes", reason: "post_forbidden" } }), {
    message: "You can't send messages in dm:@alice, so its pinned content can't be changed. Nothing was pushed.",
    nextAction: "Tell whoever asked that you can't send messages in this DM, or copy the folder and push the copy as a new artifact into a conversation you can post in.",
  });
});

test("#460: a push refused as the announcement of a shared channel the pusher's server has no copy of names no channel and no --target", async () => {
  const { formatArtifactError } = await import("./artifacts");
  const message = "This artifact is the announcement of a shared channel your server has no copy of, so you can't push a new version. Nothing was pushed.";
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN_ELSEWHERE", { publishing: true, details: { title: "Ops rules" } }), {
    message,
    nextAction: `Copy this folder to a new directory and push that: raft artifact push <new dir> --target "#channel-name" --title "Ops rules". Only an admin of that shared channel on a server that still has a copy can push this one; tell whoever asked for the change.`,
  });
  assert.deepEqual(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN_ELSEWHERE", { publishing: true, details: { title: "Ops rules" } }, "tool"), {
    message,
    nextAction: "Push your change as a new artifact homed in a conversation on your server. Only an admin of that shared channel on a server that still has a copy can push this one; tell whoever asked for the change.",
  });
  // A title a command can't quote as it is, or none: the placeholder.
  for (const details of [{ title: 'Say "hi"' }, { title: "$HOME" }, {}]) {
    assert.match(formatArtifactError("CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN_ELSEWHERE", { publishing: true, details })!.nextAction, /--title "<title>"\./);
  }
});
