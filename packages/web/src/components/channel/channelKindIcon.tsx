import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { Channel } from "../../store/channelStore";
import { useServerStore } from "../../store/serverStore";
import { useStoredChannel } from "../../store/useStoredChannel";
import { channelKindIconProps } from "./channelKind";
import type { ChannelKindSource } from "./channelKind";

export const CHANNEL_KIND_ICON_SIZE = 14;

/**
 * A channel's kind icon on any surface. Pass the channel when the surface has
 * it; else its id, looked up in the current server's channels; `type` is the
 * fallback for a channel that isn't loaded (another server's, or not in the
 * store yet), drawn from its type alone. The public page is the current
 * server's unless `serverPublicPageLive` is given.
 */
export function ChannelIcon({
  channel,
  channelId,
  type = "channel",
  serverPublicPageLive,
  size = CHANNEL_KIND_ICON_SIZE,
  className,
}: {
  channel?: ChannelKindSource | null;
  channelId?: string | null;
  type?: Channel["type"];
  serverPublicPageLive?: boolean;
  size?: number;
  className?: string;
}) {
  const stored = useStoredChannel(channel ? null : channelId);
  const currentPublicPageLive = useServerStore((s) => s.current?.publicPageLive === true);
  const source = channel ?? stored;
  if (!source) return <ChannelKindIcon type={type} size={size} className={className} />;
  // A partial row without its type (an optimistic or cached one) keeps the caller's.
  const withType = source.type ? source : { ...source, type };
  return <ChannelKindIcon {...channelKindIconProps(withType, serverPublicPageLive ?? currentPublicPageLive)} size={size} className={className} />;
}

export function ChannelKindIcon({
  type,
  size = CHANNEL_KIND_ICON_SIZE,
  className,
  onPublicPage = false,
  external = false,
  slack = false,
  feishu = false,
}: {
  type: Channel["type"];
  size?: number;
  className?: string;
  /** Anyone can read this channel on the server's public page (server public
   *  and channel visible to Guests): Lucide's globe. */
  onPublicPage?: boolean;
  /** It has a guest, a guest server or an open invite (Q12 A,
   *  isExternalMembersChannel): Lucide's two people, with the corner lock when
   *  the channel is private. Without it a joint channel keeps the branch.
   *  Surfaces don't set it by hand: channelKindIconProps / ChannelIcon choose
   *  it from the channel. */
  external?: boolean;
  /** Connected to Slack (stdrc, #proj-raft-ui:5609bab0): the Slack mark, with
   *  the corner lock when the channel is private. */
  slack?: boolean;
  /** Connected to Feishu (F6c, Kirby #botiverse-raft-IM-bridge:#74): a chat app's glyph, with the corner
   *  lock when the channel is private. */
  feishu?: boolean;
}) {
  // The icon answers "who can read what I write here" (raft-design channel.md,
  // stdrc 2026-11-21, #proj-raft-ui:5609bab0): the glyph is the widest group
  // that can (the web, Slack, people outside, the server, members), and the
  // corner holds only the lock, for a channel private in the server.
  const isPrivate = type === "private";
  if (type === "channel" && onPublicPage) return <PublicChannelGlyph size={size} className={className} />;
  if (slack && (type === "channel" || type === "private" || type === "joint")) {
    return <SlackChannelGlyph private={isPrivate} size={size} className={className} />;
  }
  if (feishu && (type === "channel" || type === "private" || type === "joint")) {
    return <FeishuChannelGlyph private={isPrivate} size={size} className={className} />;
  }
  if (external && (type === "channel" || type === "private" || type === "joint")) return <ExternalChannelGlyph private={isPrivate} size={size} className={className} />;
  if (isPrivate) return <SinglePathIcon name="lock" d={LOCK_PATH} filled size={size} className={className} />;
  if (type === "joint") return <SinglePathIcon name="git-branch" d={GIT_BRANCH_PATH} size={size} className={className} />;
  if (type === "channel") return <SinglePathIcon name="hash" d={HASH_PATH} size={size} className={className} />;
  return null;
}

// lucide's #, lock and git-branch (lucide-react 1.55), each drawn as one path:
// the same strokes on the same 24-unit grid, but an <svg> with one child
// instead of lucide's 3–5 (lines, rect, circles). The sidebar draws one per
// channel row, a few hundred on a large server (#proj-frontend:#8).
const HASH_PATH = "M4 9h16M4 15h16M10 3 8 21M16 3l-2 18";
// The private lock is ricons' PrivateIcon: a solid lock with a keyhole cut
// through it (raft-design icons.md › Private), one filled path, drawn here as
// one path like the others (`filled`).
const LOCK_PATH = "M6 9V7a6 6 0 0 1 12 0v2h-2V7a4 4 0 0 0-8 0v2ZM5 9h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3ZM11 16.73V19a1 1 0 0 0 2 0v-2.27A2 2 0 1 0 11 16.73Z";
const GIT_BRANCH_PATH = "M15 6a9 9 0 0 0-9 9V3M21 6a3 3 0 1 1-6 0a3 3 0 1 1 6 0M9 18a3 3 0 1 1-6 0a3 3 0 1 1 6 0";
// lucide's globe and users-round, the same way.
const GLOBE_PATH = "M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M12 2a14.5 14.5 0 0 0 0 20a14.5 14.5 0 0 0 0-20M2 12h20";
const USERS_PATH = "M18 21a8 8 0 0 0-16 0M5 8a5 5 0 1 0 10 0a5 5 0 1 0-10 0M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3";

/*
 * The glyphs with the corner lock are built as the channel action icons are
 * (ricons icons.md, Join / Leave): the glyph at full size and in place, the
 * lock in the bottom-right corner (x and y 14 to 22, Lucide's own corner lock),
 * and the glyph cut 1.6 short of the lock, its cut ends rounded (stdrc,
 * #proj-raft-ui:5609bab0: one construction for every icon). Each is drawn as a
 * filled outline in one path (lines of 2 on the 24 grid, outlined), so a row
 * still draws one <svg> with one child.
 */

/**
 * A private external channel: Lucide's two people with the corner lock. An
 * external channel is one with Guests, guest servers or pending external
 * invites (cindyz 10-30, #wg-rbac:0829b5df; Q12 A).
 */
const EXTERNAL_PRIVATE_CHANNEL_PATH = "M18.54 9.88 18.53 10.03 18.58 10.23 18.66 10.35 18.83 10.47 19.95 10.81 20.20 10.76 20.39 10.61 20.58 10.21 20.77 9.65 20.95 8.76 21.00 7.85 20.91 6.96 20.76 6.31 20.46 5.51 20.03 4.73 19.64 4.20 19.02 3.54 18.30 2.99 17.84 2.74 17.64 2.71 17.40 2.71 17.03 2.85 16.75 3.11 16.58 3.46 16.56 3.85 16.65 4.13 16.81 4.37 17.54 4.91 17.84 5.18 18.11 5.48 18.54 6.14 18.78 6.71 18.89 7.09 18.97 7.49 19.00 7.89 18.99 8.29 18.94 8.69 18.85 9.08ZM4.01 8.34 4.07 8.94 4.27 9.77 4.48 10.35 4.74 10.88 5.06 11.41 5.46 11.92 5.88 12.36 6.36 12.77 5.65 13.12 4.93 13.56 4.27 14.06 3.65 14.62 3.08 15.25 2.71 15.73 2.26 16.41 1.87 17.15 1.53 17.97 1.22 19.03 1.07 19.89 1.00 20.97 1.06 21.34 1.23 21.64 1.54 21.89 1.86 21.99 2.20 21.98 2.48 21.88 2.71 21.70 2.91 21.42 2.99 21.14 3.01 20.56 3.09 19.91 3.28 19.05 3.58 18.22 3.86 17.63 4.09 17.25 4.47 16.71 4.90 16.21 5.37 15.75 6.06 15.21 6.82 14.76 7.43 14.49 8.26 14.22 9.12 14.06 10.00 14.00 10.87 14.05 11.74 14.22 12.62 14.48 12.86 14.44 13.02 14.32 13.69 13.22 13.72 12.98 13.64 12.77 14.16 12.33 14.73 11.69 15.11 11.15 15.50 10.40 15.73 9.78 15.88 9.18 15.99 8.34 15.99 7.68 15.93 7.07 15.81 6.51 15.63 5.93 15.39 5.37 15.10 4.84 14.76 4.34 14.36 3.88 13.93 3.47 13.44 3.09 12.94 2.77 12.05 2.36 11.49 2.19 10.89 2.07 10.28 2.01 9.68 2.01 9.07 2.07 8.48 2.20 7.93 2.37 7.37 2.61 6.84 2.90 6.34 3.24 5.88 3.64 5.47 4.07 5.09 4.56 4.76 5.07 4.49 5.62 4.29 6.17 4.06 7.12 4.01 7.72ZM6.05 7.39 6.13 6.99 6.25 6.61 6.41 6.23 6.61 5.88 6.84 5.55 7.11 5.24 7.71 4.72 8.05 4.51 8.42 4.33 8.80 4.19 9.19 4.08 9.80 4.01 10.21 4.01 10.61 4.05 11.01 4.13 11.39 4.25 11.77 4.41 12.12 4.61 12.45 4.84 12.76 5.11 13.28 5.71 13.49 6.05 13.67 6.42 13.81 6.80 13.92 7.19 13.99 7.80 13.99 8.21 13.95 8.61 13.75 9.38 13.59 9.76 13.40 10.11 13.17 10.44 12.90 10.75 12.61 11.03 12.29 11.28 11.76 11.59 11.38 11.75 11.00 11.87 10.60 11.95 10.20 11.99 9.79 11.99 9.39 11.95 8.62 11.75 8.24 11.59 7.89 11.40 7.56 11.17 7.25 10.90 6.97 10.61 6.72 10.29 6.41 9.76 6.25 9.38 6.13 9.00 6.05 8.60 6.01 8.20 6.01 7.79ZM20.97 14.56 20.89 14.19 20.66 13.61 20.46 13.29 20.23 12.99 19.96 12.73 19.55 12.44 19.22 12.26 18.87 12.13 18.50 12.04 18.13 12.00 17.75 12.01 17.13 12.13 16.67 12.31 16.34 12.50 16.04 12.73 15.77 12.99 15.54 13.29 15.34 13.61 15.19 13.95 15.08 14.32 15.00 14.94 15.00 16.00 14.61 16.04 14.36 16.11 14.04 16.25 13.68 16.50 13.56 16.62 13.29 16.96 13.06 17.52 13.00 18.00 13.01 21.13 13.08 21.56 13.21 21.88 13.34 22.11 13.62 22.44 13.96 22.71 14.12 22.79 14.44 22.92 14.87 22.99 21.00 23.00 21.48 22.94 21.88 22.79 22.11 22.66 22.44 22.38 22.71 22.04 22.79 21.88 22.92 21.56 22.99 21.13 23.00 18.00 22.94 17.52 22.71 16.96 22.44 16.62 22.32 16.50 22.04 16.29 21.64 16.11 21.39 16.04 21.00 16.00 21.00 15.00ZM17.03 14.75 17.19 14.41 17.36 14.23 17.58 14.10 17.81 14.02 18.06 14.00 18.31 14.05 18.53 14.16 18.81 14.41 18.97 14.75 19.00 15.03 19.00 16.00 17.00 16.00 17.00 15.03ZM15.01 18.01 20.99 18.01 20.99 20.99 15.01 20.99Z";

/** People outside the server can read it: two people, with the corner lock when it is private. */
export function ExternalChannelIcon({ private: isPrivate = false, size = CHANNEL_KIND_ICON_SIZE, className }: { private?: boolean; size?: number; className?: string }) {
  return isPrivate
    ? <SinglePathIcon name="external-channel" d={EXTERNAL_PRIVATE_CHANNEL_PATH} filled size={size} className={className} />
    : <SinglePathIcon name="external-channel" d={USERS_PATH} size={size} className={className} />;
}

// The Slack mark at the size of Lucide's glyphs (x and y 3 to 21), and with
// the corner lock for a private Slack channel.
const SLACK_PATH = "M11.51 4.77 11.42 4.28 11.20 3.84 10.87 3.47 10.57 3.25 10.12 3.06 9.63 3.00 9.14 3.06 8.79 3.20 8.47 3.39 8.13 3.74 7.93 4.05 7.80 4.40 7.73 4.89 7.73 6.78 11.52 6.78ZM16.20 4.40 16.12 4.17 15.95 3.84 15.80 3.64 15.53 3.39 15.21 3.20 14.98 3.10 14.50 3.00 14.25 3.00 13.88 3.06 13.65 3.14 13.32 3.32 13.13 3.47 12.87 3.74 12.68 4.05 12.58 4.28 12.52 4.52 12.48 4.89 12.48 9.63 12.52 10.00 12.68 10.46 12.95 10.87 13.32 11.20 13.77 11.42 14.13 11.50 14.50 11.51 14.86 11.45 15.21 11.32 15.53 11.13 15.80 10.87 16.01 10.57 16.17 10.23 16.25 9.87 16.27 9.63 16.27 4.89ZM4.40 7.80 4.17 7.88 3.84 8.05 3.64 8.20 3.39 8.47 3.14 8.90 3.04 9.26 3.00 9.50 3.00 9.75 3.06 10.12 3.14 10.35 3.32 10.68 3.47 10.87 3.74 11.13 4.05 11.32 4.28 11.42 4.52 11.48 4.89 11.52 9.63 11.52 10.00 11.48 10.46 11.32 10.87 11.05 11.20 10.68 11.42 10.23 11.50 9.87 11.51 9.50 11.45 9.14 11.32 8.79 11.13 8.47 10.87 8.20 10.57 7.99 10.23 7.83 9.87 7.75 9.63 7.73 4.89 7.73ZM19.23 11.51 19.72 11.42 20.05 11.26 20.45 10.96 20.75 10.57 20.94 10.12 21.00 9.63 20.96 9.26 20.80 8.79 20.61 8.47 20.26 8.13 19.95 7.93 19.60 7.80 19.11 7.73 17.22 7.73 17.22 11.52ZM4.77 12.49 4.28 12.58 3.84 12.80 3.47 13.13 3.25 13.43 3.06 13.88 3.00 14.37 3.06 14.86 3.20 15.21 3.39 15.53 3.74 15.87 4.05 16.07 4.40 16.20 4.89 16.27 6.78 16.27 6.78 12.48ZM19.60 16.20 19.83 16.12 20.16 15.95 20.36 15.80 20.61 15.53 20.80 15.21 20.90 14.98 21.00 14.50 20.98 14.13 20.94 13.88 20.80 13.54 20.68 13.32 20.53 13.13 20.26 12.87 19.95 12.68 19.72 12.58 19.48 12.52 19.11 12.48 14.37 12.48 14.00 12.52 13.54 12.68 13.13 12.95 12.80 13.32 12.58 13.77 12.50 14.13 12.49 14.50 12.55 14.86 12.68 15.21 12.87 15.53 13.13 15.80 13.43 16.01 13.77 16.17 14.13 16.25 14.37 16.27 19.11 16.27ZM7.80 19.60 7.93 19.95 8.05 20.16 8.20 20.36 8.47 20.61 8.68 20.75 9.02 20.90 9.50 21.00 9.87 20.98 10.12 20.94 10.46 20.80 10.68 20.68 10.87 20.53 11.13 20.26 11.32 19.95 11.42 19.72 11.48 19.48 11.52 19.11 11.52 14.37 11.48 14.00 11.32 13.54 11.05 13.13 10.68 12.80 10.23 12.58 9.87 12.50 9.50 12.49 9.14 12.55 8.79 12.68 8.47 12.87 8.20 13.13 7.99 13.43 7.83 13.77 7.75 14.13 7.73 14.37 7.73 19.11ZM12.49 19.23 12.58 19.72 12.74 20.05 13.04 20.45 13.43 20.75 13.88 20.94 14.37 21.00 14.74 20.96 15.21 20.80 15.53 20.61 15.87 20.26 16.07 19.95 16.20 19.60 16.27 19.11 16.27 17.22 12.48 17.22Z";
const SLACK_LOCK_PATH = "M11.46 4.42 11.31 4.04 11.06 3.66 10.76 3.38 10.37 3.15 9.98 3.03 9.52 3.00 9.12 3.07 8.69 3.25 8.39 3.46 8.14 3.73 7.94 4.04 7.80 4.39 7.73 4.90 7.73 6.28 7.79 6.52 7.96 6.70 8.19 6.78 11.02 6.78 11.25 6.72 11.43 6.56 11.52 6.33 11.52 4.88ZM15.51 11.13 15.79 10.89 16.00 10.59 16.17 10.22 16.25 9.86 16.27 4.90 16.23 4.54 16.13 4.18 15.96 3.85 15.72 3.57 15.44 3.33 15.11 3.15 14.76 3.04 14.39 3.00 14.02 3.03 13.52 3.20 13.24 3.38 13.05 3.54 12.73 3.96 12.59 4.27 12.52 4.51 12.48 4.90 12.48 9.62 12.52 9.98 12.67 10.45 12.94 10.86 13.24 11.14 13.67 11.38 14.14 11.50 14.64 11.50 15.11 11.37ZM17.30 10.18 17.43 10.32 17.61 10.40 18.35 10.41 18.80 10.47 19.48 10.65 20.12 10.91 20.27 10.92 20.41 10.90 20.59 10.79 20.69 10.66 20.85 10.37 20.94 10.10 21.00 9.61 20.98 9.36 20.90 9.03 20.75 8.69 20.52 8.37 20.17 8.06 19.82 7.87 19.49 7.77 19.22 7.74 17.57 7.76 17.44 7.82 17.33 7.92 17.26 8.04 17.22 8.19 17.22 9.91 17.24 10.05ZM4.04 7.94 3.75 8.12 3.57 8.28 3.25 8.69 3.14 8.92 3.04 9.24 3.01 9.77 3.06 10.10 3.15 10.36 3.26 10.59 3.46 10.86 3.85 11.21 4.15 11.37 4.39 11.45 4.90 11.52 9.62 11.52 9.98 11.48 10.45 11.33 10.89 11.04 11.21 10.66 11.37 10.36 11.45 10.13 11.51 9.77 11.50 9.39 11.42 9.03 11.27 8.69 11.06 8.39 10.79 8.14 10.48 7.94 10.13 7.80 9.62 7.73 4.88 7.73 4.42 7.79ZM4.30 12.58 3.93 12.74 3.57 13.03 3.31 13.34 3.11 13.75 3.01 14.14 3.01 14.60 3.11 15.00 3.31 15.41 3.48 15.63 3.75 15.88 4.07 16.08 4.42 16.20 4.88 16.26 6.28 16.27 6.43 16.24 6.56 16.18 6.72 16.00 6.78 15.77 6.78 12.98 6.76 12.84 6.70 12.70 6.52 12.54 6.33 12.48 4.78 12.49ZM7.98 20.04 8.28 20.43 8.69 20.75 9.15 20.94 9.39 20.99 9.73 21.00 10.25 20.89 10.69 20.67 10.95 20.46 11.12 20.27 11.37 19.82 11.40 19.66 11.40 17.89 11.52 17.03 11.52 14.38 11.48 14.02 11.33 13.55 11.04 13.11 10.66 12.79 10.36 12.63 10.13 12.55 9.77 12.49 9.39 12.50 9.03 12.58 8.69 12.73 8.39 12.94 8.14 13.21 7.94 13.52 7.80 13.87 7.73 14.38 7.73 19.12 7.79 19.58ZM20.92 14.32 20.81 13.95 20.60 13.50 20.39 13.19 20.14 12.90 19.86 12.65 19.55 12.44 19.22 12.26 18.62 12.07 18.25 12.01 17.87 12.00 17.50 12.04 17.13 12.13 16.67 12.31 16.34 12.50 16.04 12.73 15.77 12.99 15.54 13.29 15.34 13.61 15.19 13.95 15.08 14.32 15.00 14.94 15.00 16.00 14.61 16.04 14.36 16.11 14.04 16.25 13.68 16.50 13.56 16.62 13.29 16.96 13.06 17.52 13.00 18.00 13.01 21.13 13.08 21.56 13.21 21.88 13.34 22.11 13.62 22.44 13.96 22.71 14.12 22.79 14.44 22.92 14.87 22.99 21.00 23.00 21.48 22.94 21.88 22.79 22.11 22.66 22.44 22.38 22.71 22.04 22.79 21.88 22.92 21.56 22.99 21.13 23.00 18.00 22.94 17.52 22.71 16.96 22.44 16.62 22.32 16.50 22.04 16.29 21.64 16.11 21.39 16.04 21.00 16.00 21.00 14.94ZM17.07 14.63 17.19 14.41 17.36 14.23 17.69 14.05 18.06 14.00 18.31 14.05 18.53 14.16 18.81 14.41 18.97 14.75 19.00 15.03 19.00 16.00 17.00 16.00 17.00 15.03ZM15.01 18.01 20.99 18.01 21.00 18.07 20.99 20.99 15.01 20.99Z";

/**
 * A channel connected to Slack (stdrc, #proj-raft-ui:5609bab0): the Slack mark,
 * with the corner lock when it is private. One glyph, a native tooltip and a
 * screen-reader phrase, like the other glyphs with a meaning of their own.
 */
function SlackChannelGlyph({ private: isPrivate, size, className }: { private: boolean; size: number; className?: string }) {
  const { formatMessage } = useIntl();
  return (
    <MeaningfulGlyph label={formatMessage({ id: isPrivate ? "channel.slackConnectedPrivate" : "channel.slackConnected" })}>
      <SinglePathIcon name="slack-channel" d={isPrivate ? SLACK_LOCK_PATH : SLACK_PATH} filled size={size} className={className} />
    </MeaningfulGlyph>
  );
}

// A channel connected to a chat app with no official mark to draw (Feishu: no public brand vector; Kirby,
// #botiverse-raft-IM-bridge:#74): Lucide's messages-square, and, for a private channel, the same glyph
// outlined, cut 1.6 short of the corner lock with rounded ends, and the lock (the Slack lock's own
// subpaths), as the other locked glyphs are built.
const CHAT_APP_PATH = "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2zM18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1";
const CHAT_APP_LOCK_PATH = "M10.13 14.01 10.22 14.02 10.30 14.05 10.39 14.08 10.47 14.12 10.54 14.16 10.62 14.21 10.69 14.27 10.75 14.34 10.80 14.40 10.85 14.48 10.90 14.56 10.93 14.64 10.96 14.72 10.98 14.81 10.99 14.90 11.00 15.00 11.00 15.96 11.01 16.10 11.02 16.20 11.04 16.29 11.08 16.38 11.12 16.47 11.17 16.55 11.25 16.66 11.28 16.69 11.32 16.77 11.37 16.85 11.40 16.93 11.43 17.01 11.45 17.10 11.46 17.19 11.47 17.28 11.47 17.37 11.45 17.46 11.44 17.54 11.41 17.63 11.37 17.71 11.33 17.79 11.28 17.87 11.23 17.94 11.17 18.00 11.10 18.06 11.03 18.11 10.95 18.16 10.87 18.20 10.79 18.23 10.70 18.26 10.62 18.27 10.53 18.28 10.44 18.29 10.35 18.28 10.26 18.26 10.17 18.24 10.09 18.21 10.01 18.17 9.93 18.13 9.86 18.08 9.79 18.02 9.72 17.95 9.70 17.93 9.65 17.86 9.53 17.71 9.48 17.63 9.38 17.46 9.33 17.37 9.25 17.19 9.21 17.10 9.14 16.92 9.12 16.82 9.07 16.63 9.05 16.53 9.02 16.34 9.01 16.25 9.00 16.05 9.00 16.00 9.00 15.00 9.00 14.91 9.02 14.82 9.04 14.73 9.06 14.65 9.10 14.57 9.14 14.49 9.19 14.41 9.24 14.34 9.31 14.28 9.37 14.22 9.45 14.17 9.52 14.12 9.60 14.08 9.69 14.05 9.77 14.03 9.86 14.01 9.95 14.00 10.04 14.00ZM12.05 1.00 12.25 1.01 12.34 1.02 12.53 1.05 12.63 1.07 12.82 1.12 12.92 1.15 13.10 1.21 13.19 1.25 13.37 1.33 13.46 1.38 13.63 1.48 13.71 1.53 13.86 1.65 13.94 1.72 14.09 1.85 14.15 1.91 14.29 2.06 14.35 2.14 14.47 2.29 14.52 2.37 14.62 2.54 14.67 2.63 14.75 2.81 14.79 2.90 14.86 3.08 14.88 3.17 14.93 3.37 14.95 3.47 14.98 3.66 14.99 3.75 15.00 3.95 15.00 4.00 15.00 9.00 15.00 9.02 15.00 9.05 14.99 9.25 14.98 9.34 14.95 9.53 14.93 9.63 14.88 9.82 14.86 9.92 14.79 10.10 14.75 10.19 14.67 10.37 14.62 10.46 14.52 10.63 14.47 10.71 14.35 10.86 14.29 10.94 14.15 11.09 14.09 11.15 13.94 11.29 13.86 11.35 13.71 11.47 13.63 11.52 13.46 11.62 13.37 11.67 13.19 11.75 13.10 11.79 12.92 11.86 12.82 11.88 12.63 11.93 12.53 11.95 12.34 11.98 12.25 11.99 12.05 12.00 12.00 12.00 6.41 12.00 2.71 15.71 2.64 15.77 2.57 15.82 2.49 15.87 2.42 15.91 2.33 15.94 2.25 15.97 2.16 15.99 2.07 16.00 1.98 16.00 1.89 15.99 1.80 15.98 1.72 15.96 1.63 15.93 1.55 15.89 1.47 15.85 1.40 15.80 1.33 15.74 1.27 15.68 1.21 15.61 1.16 15.54 1.11 15.46 1.07 15.38 1.04 15.29 1.02 15.21 1.01 15.12 1.00 15.00 1.00 4.00 1.00 3.95 1.01 3.75 1.02 3.66 1.05 3.47 1.07 3.37 1.12 3.17 1.15 3.08 1.21 2.90 1.25 2.81 1.33 2.63 1.38 2.54 1.48 2.37 1.53 2.29 1.65 2.14 1.72 2.06 1.85 1.91 1.91 1.85 2.06 1.72 2.14 1.65 2.29 1.53 2.37 1.48 2.54 1.38 2.63 1.33 2.81 1.25 2.90 1.21 3.08 1.15 3.17 1.12 3.37 1.07 3.47 1.05 3.66 1.02 3.75 1.01 3.95 1.00 4.00 1.00 12.00 1.00ZM4.03 3.00 3.90 3.01 3.80 3.02 3.71 3.04 3.62 3.08 3.53 3.12 3.45 3.17 3.36 3.23 3.29 3.29 3.23 3.36 3.17 3.45 3.12 3.53 3.08 3.62 3.04 3.71 3.02 3.80 3.01 3.90 3.00 4.03 3.00 12.59 5.29 10.29 5.36 10.23 5.43 10.18 5.51 10.13 5.58 10.09 5.67 10.06 5.75 10.03 5.84 10.01 5.93 10.00 6.00 10.00 11.97 10.00 12.10 9.99 12.20 9.98 12.29 9.96 12.38 9.92 12.47 9.88 12.55 9.83 12.64 9.77 12.71 9.71 12.77 9.63 12.83 9.55 12.88 9.47 12.92 9.38 12.96 9.29 12.98 9.20 12.99 9.10 13.00 8.96 13.00 4.03 12.99 3.90 12.98 3.80 12.96 3.71 12.92 3.62 12.88 3.53 12.83 3.45 12.77 3.36 12.71 3.29 12.64 3.23 12.55 3.17 12.47 3.12 12.38 3.08 12.29 3.04 12.20 3.02 12.10 3.01 11.97 3.00ZM20.05 8.00 20.25 8.01 20.34 8.02 20.53 8.05 20.63 8.07 20.82 8.12 20.92 8.14 21.10 8.21 21.19 8.25 21.37 8.33 21.46 8.38 21.63 8.48 21.71 8.53 21.86 8.65 21.94 8.71 22.09 8.85 22.15 8.91 22.29 9.06 22.35 9.14 22.47 9.29 22.52 9.37 22.62 9.54 22.67 9.63 22.75 9.81 22.79 9.90 22.86 10.08 22.88 10.18 22.93 10.37 22.95 10.47 22.98 10.66 22.99 10.75 23.00 10.95 23.00 11.00 23.00 11.09 23.00 11.18 22.98 11.27 22.96 11.36 22.94 11.44 22.90 11.52 22.86 11.60 22.81 11.68 22.75 11.75 22.69 11.81 22.63 11.87 22.55 11.92 22.48 11.97 22.40 12.01 22.31 12.04 22.23 12.06 22.14 12.08 22.05 12.09 21.96 12.09 21.87 12.08 21.78 12.07 21.70 12.04 21.61 12.01 21.53 11.97 21.45 11.93 21.38 11.88 21.32 11.82 21.25 11.76 21.20 11.69 21.15 11.61 21.10 11.53 21.07 11.45 21.04 11.37 21.02 11.28 21.00 11.19 21.00 11.09 21.00 11.03 20.99 10.90 20.98 10.80 20.95 10.71 20.92 10.62 20.88 10.53 20.83 10.45 20.77 10.36 20.71 10.29 20.64 10.23 20.55 10.17 20.47 10.12 20.38 10.08 20.29 10.04 20.20 10.02 20.10 10.01 19.97 10.00 18.00 10.00 17.91 10.00 17.82 9.98 17.73 9.96 17.65 9.94 17.57 9.90 17.49 9.86 17.41 9.81 17.34 9.76 17.28 9.69 17.22 9.63 17.17 9.55 17.12 9.48 17.08 9.40 17.05 9.31 17.03 9.23 17.01 9.14 17.00 9.05 17.00 8.96 17.01 8.87 17.02 8.78 17.05 8.70 17.08 8.61 17.12 8.53 17.16 8.46 17.21 8.38 17.27 8.31 17.34 8.25 17.41 8.20 17.48 8.15 17.56 8.10 17.64 8.07 17.72 8.04 17.81 8.02 17.90 8.01 18.00 8.00 20.00 8.00ZM20.92 14.32 20.81 13.95 20.60 13.50 20.39 13.19 20.14 12.90 19.86 12.65 19.55 12.44 19.22 12.26 18.62 12.07 18.25 12.01 17.87 12.00 17.50 12.04 17.13 12.13 16.67 12.31 16.34 12.50 16.04 12.73 15.77 12.99 15.54 13.29 15.34 13.61 15.19 13.95 15.08 14.32 15.00 14.94 15.00 16.00 14.61 16.04 14.36 16.11 14.04 16.25 13.68 16.50 13.56 16.62 13.29 16.96 13.06 17.52 13.00 18.00 13.01 21.13 13.08 21.56 13.21 21.88 13.34 22.11 13.62 22.44 13.96 22.71 14.12 22.79 14.44 22.92 14.87 22.99 21.00 23.00 21.48 22.94 21.88 22.79 22.11 22.66 22.44 22.38 22.71 22.04 22.79 21.88 22.92 21.56 22.99 21.13 23.00 18.00 22.94 17.52 22.71 16.96 22.44 16.62 22.32 16.50 22.04 16.29 21.64 16.11 21.39 16.04 21.00 16.00 21.00 14.94ZM17.07 14.63 17.19 14.41 17.36 14.23 17.69 14.05 18.06 14.00 18.31 14.05 18.53 14.16 18.81 14.41 18.97 14.75 19.00 15.03 19.00 16.00 17.00 16.00 17.00 15.03ZM15.01 18.01 20.99 18.01 21.00 18.07 20.99 20.99 15.01 20.99Z";

function FeishuChannelGlyph({ private: isPrivate, size, className }: { private: boolean; size: number; className?: string }) {
  const { formatMessage } = useIntl();
  return (
    <MeaningfulGlyph label={formatMessage({ id: isPrivate ? "channel.feishuConnectedPrivate" : "channel.feishuConnected" })}>
      {isPrivate
        ? <SinglePathIcon name="feishu-channel" d={CHAT_APP_LOCK_PATH} filled size={size} className={className} />
        : <SinglePathIcon name="feishu-channel" d={CHAT_APP_PATH} size={size} className={className} />}
    </MeaningfulGlyph>
  );
}

/**
 * A lucide-style icon in one path; keeps lucide's classes, which tests and
 * styles select. `filled`: the path is an outlined drawing (lines of 2
 * already outlined), filled and not stroked.
 */
function SinglePathIcon({ name, d, size, className, filled = false }: { name: string; d: string; size: number; className?: string; filled?: boolean }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      fillRule={filled ? "evenodd" : undefined}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth={filled ? undefined : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`lucide lucide-${name}${className ? ` ${className}` : ""}`}
    >
      <path d={d} />
    </svg>
  );
}

/** The external glyph with its meaning as text, like the globe (one glyph, a native tooltip, a screen-reader phrase). */
function ExternalChannelGlyph({ private: isPrivate, size, className }: { private: boolean; size: number; className?: string }) {
  const { formatMessage } = useIntl();
  return (
    <MeaningfulGlyph label={formatMessage({ id: isPrivate ? "channel.externalMembersPrivate" : "channel.externalMembers" })}>
      <ExternalChannelIcon private={isPrivate} size={size} className={className} />
    </MeaningfulGlyph>
  );
}

/**
 * The glyph carries meaning, so screen readers get it as text and pointer
 * users as a native tooltip (cindyz: "顺手加一下"), like the server-name globe.
 */
function PublicChannelGlyph({ size, className }: { size: number; className?: string }) {
  const { formatMessage } = useIntl();
  return (
    <MeaningfulGlyph label={formatMessage({ id: "channel.publicPageReadable" })}>
      <GlobeIcon size={size} className={className} />
    </MeaningfulGlyph>
  );
}

/** A glyph that carries meaning: the label as a native tooltip and as text for screen readers. */
function MeaningfulGlyph({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center" title={label}>
      {children}
      {/* The comma keeps it a separate phrase before the channel name. */}
      <span className="sr-only">{`${label}, `}</span>
    </span>
  );
}

/** Lucide's globe: anyone on the web can read the channel. */
function GlobeIcon({ size, className }: { size: number; className?: string }) {
  return <SinglePathIcon name="globe" d={GLOBE_PATH} size={size} className={className} />;
}
