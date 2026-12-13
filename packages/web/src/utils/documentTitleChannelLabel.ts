/**
 * Kept out of browserDocumentTitle.ts: that module is in the public Artifact
 * page's static imports (scripts/check-entry-chunk-structure.ts), and
 * channelDisplayName reads the app's stores.
 */
import type { IntlShape } from "react-intl";
import { channelDisplayName } from "../components/agent/channelDisplayName";
import type { Channel } from "../store/channelStore";

/**
 * A channel's part of the page title: `#name`, `@peer` for a DM, and for an
 * agent's Lounge `loungeTitle` ("{Name}'s Lounge", useLoungeTitleForChannel),
 * never its reserved slug.
 */
export function documentTitleChannelLabel(channel: Channel | null | undefined, loungeTitle: string | null, formatMessage: IntlShape["formatMessage"]): string | null {
  if (!channel) return null;
  if (channel.loungeAgentId) return loungeTitle;
  if (channel.type === "dm") {
    const peerLabel = (channel.peerDisplayName || channel.peerName || channel.name).trim();
    return peerLabel ? `@${peerLabel}` : null;
  }
  const channelName = channel.name.trim();
  return channelName ? channelDisplayName({ id: channel.id, name: channelName }, { formatMessage }).label : null;
}
