/**
 * The Slack row of the inbound provider renderer table
 * (externalInboundProviderRenderers.ts): how a Slack message body becomes a
 * Raft body. Moved unchanged out of externalInboundWorkerService.ts (Feishu
 * bridge step 0-A, design "飞书 bridge MVP" 7.2): emoji shortcodes, Slack user
 * groups, picked members (`<@U…>` as `+slack:` labels, with where each label
 * was written), the text scanned for typed `@name` (Slack's `<…>` tokens
 * removed) and the picked member ids a bot mention is read from.
 */
import { and, eq, inArray } from "drizzle-orm";
import { AGENT_EXTERNAL_SENDER_UNNAMED, normalizeAgentExternalSenderDisplayName } from "@botiverse/raft-shared";

import { externalActorProjections } from "../db/schema";
import type {
  ExternalInboundMemberSpan,
  ExternalInboundProviderRenderer,
  ExternalInboundRenderContext,
} from "./externalInboundProviderRenderers";
import { renderSlackEmojiShortcodes } from "./slackEmojiShortcodes";
import { formatSlackOutsideName, renderSlackUsergroupMentions, SLACK_OUTSIDE_UNKNOWN_NAME } from "./slackMentionTokens";

export const SLACK_NATIVE_USER_MENTION = /<@([A-Z0-9]{2,160})(?:\|[^>\r\n]{1,160})?>/gu;

/**
 * The Slack handle of a member picked in Slack, when it is one: a single word
 * of letters, digits, `.`, `_`, `-`, and not the opaque member ID itself.
 */
export function slackMentionHandle(
  providerUserId: string,
  actor: Pick<typeof externalActorProjections.$inferSelect, "handles">,
): string | null {
  const opaqueId = providerUserId.trim().toLocaleLowerCase("en-US");
  return actor.handles.find((candidate) => (
    /^[\p{L}\p{N}._-]{1,80}$/u.test(candidate)
    && candidate.trim().toLocaleLowerCase("en-US") !== opaqueId
  )) ?? null;
}

/**
 * The name a Slack member picked in Slack (`<@U…>`) is written by: the Slack
 * handle, else the display name, else none (`unknown`). It is written as
 * `@名字` / `@名字（Slack）` (imMemberInboundLabel: marked whenever the name
 * looks like a Raft account, so it never reads as a Raft mention), or, where
 * no label is left for the name, `+slack:<name>` (formatSlackOutsideName:
 * `+slack:bob`, `+slack:"Bob Smith"`).
 */
function slackMentionName(
  providerUserId: string,
  actor: Pick<typeof externalActorProjections.$inferSelect, "displayName" | "handles">,
): string | null {
  const opaqueId = providerUserId.trim().toLocaleLowerCase("en-US");
  const displayName = actor.displayName.trim();
  return [
    slackMentionHandle(providerUserId, actor) ?? "",
    displayName.toLocaleLowerCase("en-US") === opaqueId ? "" : displayName,
  ].find((candidate) => normalizeAgentExternalSenderDisplayName(candidate) !== AGENT_EXTERNAL_SENDER_UNNAMED) ?? null;
}

const SLACK_RENDERED_MENTION_MAX_BYTES = 40_000;

/**
 * Where the bridge wrote the label of a Slack member picked in Slack into a
 * body: JS string indices (UTF-16 code units) into that body, end exclusive.
 * `label` is the exact text written there (slackMentionLabel's output).
 */
export type SlackPickedMemberSpan = ExternalInboundMemberSpan;

/**
 * Writes each `<@U…>` token as its member's label (`+slack:<name>`), or
 * `+slack:unknown` when the member has none, and returns where each label
 * from `labelsByProviderUserId` was written: the same pass writes the text
 * and the spans, so they cannot differ. `+slack:unknown` gets no span.
 */
export function renderSlackInboundMentionLabelsWithSpans(
  content: string,
  labelsByProviderUserId: ReadonlyMap<string, string>,
): { content: string; spans: SlackPickedMemberSpan[] } {
  let rendered = "";
  let cursor = 0;
  const spans: SlackPickedMemberSpan[] = [];
  for (const match of content.matchAll(SLACK_NATIVE_USER_MENTION)) {
    rendered += content.slice(cursor, match.index);
    const providerUserId = match[1]!;
    const label = labelsByProviderUserId.get(providerUserId);
    if (label === undefined) {
      rendered += SLACK_OUTSIDE_UNKNOWN_NAME;
    } else {
      spans.push({ providerUserId, label, start: rendered.length, end: rendered.length + label.length });
      rendered += label;
    }
    cursor = match.index + match[0].length;
  }
  rendered += content.slice(cursor);
  if (Buffer.byteLength(rendered, "utf8") <= SLACK_RENDERED_MENTION_MAX_BYTES) return { content: rendered, spans };
  // A pathological body can contain thousands of short mention tokens. Keep
  // the accepted content bound without restoring opaque provider identifiers:
  // `+slack:unknown` is longer than the shortest token, so it is written only
  // while it fits, and any token after that is dropped. No member is named,
  // so there are no spans.
  let budget = SLACK_RENDERED_MENTION_MAX_BYTES
    - Buffer.byteLength(content.replace(SLACK_NATIVE_USER_MENTION, ""), "utf8");
  const unknownBytes = Buffer.byteLength(SLACK_OUTSIDE_UNKNOWN_NAME, "utf8");
  return {
    content: content.replace(SLACK_NATIVE_USER_MENTION, () => {
      if (budget < unknownBytes) return "";
      budget -= unknownBytes;
      return SLACK_OUTSIDE_UNKNOWN_NAME;
    }),
    spans: [],
  };
}

export function renderSlackInboundMentionLabels(
  content: string,
  labelsByProviderUserId: ReadonlyMap<string, string>,
): string {
  return renderSlackInboundMentionLabelsWithSpans(content, labelsByProviderUserId).content;
}

/**
 * A Slack-bridged body: emoji shortcodes, then Slack user groups (`@<Raft
 * name>` for one Raft recognises, `+slack:<label>` otherwise), then picked
 * Slack members (`+slack:<name>`). Members are written last, so the spans
 * their pass returns are already positions in the finished body; only the
 * attachment marker can still change it (the worker keeps the spans still in
 * place).
 */
async function renderSlackInboundBody(
  content: string,
  context: ExternalInboundRenderContext,
): Promise<{ content: string; spans: ExternalInboundMemberSpan[] }> {
  const { executor, event, memberProfiles: providerProfiles, principalLabels: usergroupLabels } = context;
  const groupContent = renderSlackUsergroupMentions(renderSlackEmojiShortcodes(content), usergroupLabels);
  const providerUserIds = [...new Set(
    [...content.matchAll(SLACK_NATIVE_USER_MENTION)].map((match) => match[1]!),
  )];
  if (providerUserIds.length === 0) return { content: groupContent, spans: [] };
  const actors = await executor.select({
    externalActorId: externalActorProjections.externalActorId,
    displayName: externalActorProjections.displayName,
    handles: externalActorProjections.handles,
  }).from(externalActorProjections).where(and(
    eq(externalActorProjections.provider, "slack"),
    eq(externalActorProjections.appRegistrationId, event.appRegistrationId),
    eq(externalActorProjections.installId, event.installId),
    eq(externalActorProjections.workspaceId, event.workspaceId),
    inArray(externalActorProjections.externalActorId, providerUserIds),
    eq(externalActorProjections.state, "active"),
    eq(externalActorProjections.deactivated, false),
  ));
  const names = new Map(providerProfiles.map((profile) => [
    profile.providerUserId,
    slackMentionName(profile.providerUserId, {
      displayName: profile.displayName,
      handles: profile.handle ? [profile.handle] : [],
    }),
  ]));
  for (const actor of actors) {
    names.set(actor.externalActorId, slackMentionName(actor.externalActorId, actor));
  }
  const imLabels = context.imMemberLabels
    ? await context.imMemberLabels("slack", [...new Set([...names.values()].filter((name) => name !== null))])
    : null;
  const labels = new Map([...names].map(([providerUserId, name]) => [
    providerUserId,
    (name !== null ? imLabels?.get(name) : undefined) ?? formatSlackOutsideName(name ?? ""),
  ]));
  return renderSlackInboundMentionLabelsWithSpans(groupContent, labels);
}


/** Slack's own `<…>` tokens (members, user groups, links, channels), removed before scanning for typed `@name`. */
const SLACK_ANGLE_TOKEN = /<[^<>\r\n]*>/gu;

export const SLACK_INBOUND_RENDERER: ExternalInboundProviderRenderer = {
  provider: "slack",
  render: async (content, context) => ({
    ...await renderSlackInboundBody(content, context),
    // The author's own text with Slack's `<…>` tokens removed, so a picked
    // Slack user or user group is never matched a second time by its label.
    mentionScanText: content.replace(SLACK_ANGLE_TOKEN, " "),
  }),
  memberResolverHandle: (actor) => slackMentionHandle(actor.externalActorId, actor) ?? actor.externalActorId,
  // A native `<@U…>` of the bridge bot, among the first 50 distinct members the
  // author picked, addresses the bound channel's agents: the only addressable
  // Raft agent set a Slack user can mean.
  nativeBotMentionWakesAgents: (content, botUserId) => Boolean(botUserId) && [...new Set(
    [...content.matchAll(SLACK_NATIVE_USER_MENTION)].map((match) => match[1]!),
  )].slice(0, 50).includes(botUserId!),
};
