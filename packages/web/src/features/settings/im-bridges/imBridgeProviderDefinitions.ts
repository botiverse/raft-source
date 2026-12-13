import type { ImBridgeProviderId, ImBridgeProviderUserCapabilities, ImBridgeSyncDirections } from "@botiverse/raft-shared";
import type { MessageId } from "../../../i18n/messages";

// The web's part of each IM bridge provider (ia-proposal §4, §5; v3 design §3): what a page says about it that the
// server does not (its name, how it connects, what its conversations are called), and the three "What syncs" rows
// the API's capabilities don't carry (Kirby's v3 open item 2, AppFather bfae94ef: text, card updates, sender
// avatars). A new provider adds one entry here; the page, the dialogs and the rows read only this and the API.

/** A sync direction that doesn't exist for this provider (a card from the IM) shows "—", not "Doesn't sync". */
export type ImBridgeDirectionFact = boolean | null;

export interface ImBridgeExtraDirections {
  readonly toIm: ImBridgeDirectionFact;
  readonly fromIm: ImBridgeDirectionFact;
}

export interface ImBridgeProviderDefinition {
  readonly id: ImBridgeProviderId;
  /** "Slack", "Feishu" in the reader's language. */
  readonly nameId: MessageId;
  /** The chooser's line under the name: how it connects, then about how long it takes. */
  readonly howToConnectId: MessageId;
  readonly durationId: MessageId;
  /** The chooser's primary button once this provider is picked ("Continue to Slack": it leaves for Slack). */
  readonly continueId: MessageId;
  /** What the IM calls the thing a channel links to, in a sentence: "channel", "group". */
  readonly conversationNounId: MessageId;
  /** The picker's name for it: "Slack channel", "Feishu group". */
  readonly conversationFieldId: MessageId;
  /** The picker's search box: "Search Slack channels". */
  readonly searchConversationsId: MessageId;
  readonly text: ImBridgeExtraDirections;
  readonly cardUpdates: ImBridgeExtraDirections;
  readonly senderAvatars: ImBridgeExtraDirections;
}

/** In display order (the chooser, and connections of equal standing). */
export const IM_BRIDGE_PROVIDER_DEFINITIONS: readonly ImBridgeProviderDefinition[] = [
  {
    id: "slack",
    nameId: "settings.imBridges.provider.slack",
    howToConnectId: "settings.imBridges.provider.slack.howToConnect",
    durationId: "settings.imBridges.provider.slack.duration",
    continueId: "settings.imBridges.choose.continueToSlack",
    conversationNounId: "settings.imBridges.noun.channel",
    conversationFieldId: "settings.imBridges.dialog.slackChannel",
    searchConversationsId: "settings.imBridges.dialog.searchSlack",
    text: { toIm: true, fromIm: true },
    // A Raft card's later edits reach its text copy in Slack (chat.update); a card from Slack isn't a thing Raft reads.
    cardUpdates: { toIm: true, fromIm: null },
    senderAvatars: { toIm: true, fromIm: true },
  },
  {
    id: "feishu",
    nameId: "settings.imBridges.provider.feishu",
    howToConnectId: "settings.imBridges.provider.feishu.howToConnect",
    durationId: "settings.imBridges.provider.feishu.duration",
    continueId: "settings.imBridges.choose.continue",
    conversationNounId: "settings.imBridges.noun.group",
    conversationFieldId: "settings.imBridges.dialog.feishuGroup",
    searchConversationsId: "settings.imBridges.dialog.searchFeishu",
    text: { toIm: true, fromIm: true },
    // Gap list rows 12 and 13 (2026-12-08): card updates and per-message avatars don't reach Feishu; Feishu senders
    // have no avatar in Raft yet.
    cardUpdates: { toIm: false, fromIm: null },
    senderAvatars: { toIm: false, fromIm: false },
  },
];

const BY_ID = new Map(IM_BRIDGE_PROVIDER_DEFINITIONS.map((definition) => [definition.id, definition]));

export function imBridgeProviderDefinition(id: ImBridgeProviderId): ImBridgeProviderDefinition {
  return BY_ID.get(id)!;
}

export type ImBridgeCapabilityRowKey =
  | "text" | "threads" | "mentions" | "files" | "reactions" | "edits" | "deletes" | "cardUpdates" | "senderAvatars";

export interface ImBridgeCapabilityRow {
  readonly key: ImBridgeCapabilityRowKey;
  readonly labelId: MessageId;
  readonly toIm: ImBridgeDirectionFact;
  readonly fromIm: ImBridgeDirectionFact;
}

const ROW_LABEL_ID: Record<ImBridgeCapabilityRowKey, MessageId> = {
  text: "settings.imBridges.syncs.text",
  threads: "settings.imBridges.syncs.threads",
  mentions: "settings.imBridges.syncs.mentions",
  files: "settings.imBridges.syncs.files",
  reactions: "settings.imBridges.syncs.reactions",
  edits: "settings.imBridges.syncs.edits",
  deletes: "settings.imBridges.syncs.deletes",
  cardUpdates: "settings.imBridges.syncs.cardUpdates",
  senderAvatars: "settings.imBridges.syncs.senderAvatars",
};

/** The "What syncs" table of a connection, in the design's row order: the API's six rows and the web's three. */
export function imBridgeCapabilityRows(
  definition: ImBridgeProviderDefinition,
  capabilities: ImBridgeProviderUserCapabilities,
): ImBridgeCapabilityRow[] {
  const fromApi = (key: ImBridgeCapabilityRowKey, directions: ImBridgeSyncDirections): ImBridgeCapabilityRow => (
    { key, labelId: ROW_LABEL_ID[key], toIm: directions.toIm, fromIm: directions.fromIm }
  );
  const fromWeb = (key: ImBridgeCapabilityRowKey, directions: ImBridgeExtraDirections): ImBridgeCapabilityRow => (
    { key, labelId: ROW_LABEL_ID[key], toIm: directions.toIm, fromIm: directions.fromIm }
  );
  return [
    fromWeb("text", definition.text),
    fromApi("threads", capabilities.threads),
    fromApi("mentions", capabilities.mentions),
    fromApi("files", capabilities.files),
    fromApi("reactions", capabilities.reactions),
    fromApi("edits", capabilities.edits),
    fromApi("deletes", capabilities.deletes),
    fromWeb("cardUpdates", definition.cardUpdates),
    fromWeb("senderAvatars", definition.senderAvatars),
  ];
}
