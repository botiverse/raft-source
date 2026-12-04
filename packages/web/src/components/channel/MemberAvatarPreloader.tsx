import type { ChannelAgent, ChannelHuman } from "../../hooks/useChannelMembers";
import AvatarSlot from "../ui/AvatarSlot";

const STRIP_MAX_ROWS = 3;
const STRIP_FALLBACK_COLUMNS = 7;
const STRIP_PRELOAD_LIMIT = STRIP_MAX_ROWS * STRIP_FALLBACK_COLUMNS;

/**
 * Warm the exact avatar renderers used by the strip while the drawer is still
 * closed. Member data is fetched by ChatPanel for mentions on page mount; this
 * tiny offscreen surface lets uploaded images settle in the browser cache
 * at the same time instead of making the first drawer open pay for it.
 * The limit matches the largest strip viewport, so a large channel does not
 * turn preloading into an unbounded background gallery.
 */
export function MemberAvatarPreloader({
  channelAgents,
  channelHumans,
  loading,
}: {
  channelAgents: ChannelAgent[];
  channelHumans: ChannelHuman[];
  loading: boolean;
}) {
  if (loading) return null;
  const humans = channelHumans.slice(0, STRIP_PRELOAD_LIMIT);
  const remaining = Math.max(0, STRIP_PRELOAD_LIMIT - humans.length);
  const agents = channelAgents
    .filter((agent) => agent.avatarUrl && !agent.avatarUrl.startsWith("pixel:"))
    .slice(0, remaining);

  return (
    <div
      className="pointer-events-none absolute size-px overflow-hidden opacity-0"
      aria-hidden="true"
      data-testid="channel-overflow-avatar-preloader"
    >
      {humans.map((human) => (
        <AvatarSlot
          key={human.id}
          context="panel-header"
          type="human"
          humanAvatarUrl={human.avatarUrl}
        />
      ))}
      {agents.map((agent) => (
        <img key={agent.id} src={agent.avatarUrl!} alt="" />
      ))}
    </div>
  );
}
