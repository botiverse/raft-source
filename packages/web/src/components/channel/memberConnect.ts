import { useEffect, useState, useSyncExternalStore } from "react";
import api from "../../api/client";
import type { MessageId } from "../../i18n/messages";
import type { Channel } from "../../store/channelStore";
import type { Server } from "../../store/serverStore";
import { useServerStore } from "../../store/serverStore";
import { DEFAULT_COMMUNITY_SERVER_SLUG, CHINESE_COMMUNITY_SERVER_SLUG } from "../../utils/communityServers";
import { refusalSentenceOf } from "../../utils/apiErrorResponse";
import { apiErrorStatus, approverErrorMessage, listedCodeOf, refusalAsError } from "../externalInvite/externalInviteAccept";
import type { RefusalMessage, ServerConnectOutcome, ServerOwnerRef } from "../externalInvite/externalInviteAccept";

/**
 * A channel member connects a server they own or administer to the channel,
 * no host approval (#wg-rbac:#36, design Wef3ZksBhcoE6GVV4nCskn, entry C:
 * the Connected servers ⋯ menu). POST /channels/:id/connect-my-servers
 * (`:id` the viewer's own copy) answers each chosen server on its own. The
 * route answers 404 for anyone not in the channel; there is no list endpoint for a member, so the servers offered are derived here from the viewer's
 * own servers and the channel's connected ones, by the server's rule
 * (listConnectableServers: not the host, not connected, no community server,
 * owner or admin to connect it).
 */

type MemberConnectChannel = Pick<Channel, "id" | "name" | "type" | "serverId" | "archivedAt" | "joined" | "jointServers"> & Partial<Pick<Channel, "jointRole">>;

/** Why a server of the viewer's is listed but can't be chosen. */
export type MemberConnectRowState = "eligible" | "connected" | "notAdmin";

export interface MemberConnectRow {
  server: Pick<Server, "id" | "name" | "slug" | "avatarUrl" | "role">;
  state: MemberConnectRowState;
}

const COMMUNITY_SLUGS = new Set<string>([DEFAULT_COMMUNITY_SERVER_SLUG, CHINESE_COMMUNITY_SERVER_SLUG]);

/** Private channels and channels shared with other servers take a member's server; never #all, an archived one or one the viewer isn't in. */
function isMemberConnectChannel(channel: MemberConnectChannel | null | undefined, currentServerId: string | null): channel is MemberConnectChannel {
  if (!channel || !currentServerId || channel.archivedAt || channel.joined !== true) return false;
  if (channel.type === "joint") return Boolean(channel.jointServers?.some((server) => server.status === "active"));
  return channel.type === "private" && channel.name !== "all" && (!channel.serverId || channel.serverId === currentServerId);
}

/** The host: the joint's host row, else (a private channel) the current server. */
export function memberConnectHostServerId(channel: MemberConnectChannel, currentServerId: string): string {
  if (channel.type !== "joint") return currentServerId;
  return channel.jointServers?.find((server) => server.role === "host")?.serverId ?? currentServerId;
}

/**
 * The viewer's servers the dialog lists, chosen ones first: those they own or
 * administer and that aren't in the channel (eligible), then those in it
 * already, then those they only belong to. Never the host, a server they are
 * a Guest of, or a community server. Empty when the channel takes none.
 */
export function memberConnectRows(
  channel: MemberConnectChannel | null | undefined,
  servers: readonly Pick<Server, "id" | "name" | "slug" | "avatarUrl" | "role">[],
  currentServerId: string | null,
): MemberConnectRow[] {
  if (!isMemberConnectChannel(channel, currentServerId) || !currentServerId) return [];
  const hostServerId = memberConnectHostServerId(channel, currentServerId);
  const connected = new Set((channel.jointServers ?? []).filter((server) => server.status === "active").map((server) => server.serverId));
  if (channel.type !== "joint") connected.add(currentServerId);
  const rank: Record<MemberConnectRowState, number> = { eligible: 0, connected: 1, notAdmin: 2 };
  return servers
    .filter((server) => server.id !== hostServerId && server.role !== "guest" && !COMMUNITY_SLUGS.has(server.slug))
    .map((server): MemberConnectRow => ({
      server,
      state: connected.has(server.id) ? "connected" : server.role === "owner" || server.role === "admin" ? "eligible" : "notAdmin",
    }))
    .sort((a, b) => rank[a.state] - rank[b.state] || a.server.name.localeCompare(b.server.name));
}

/**
 * Whether the Connected servers ⋯ offers Connect your servers, and what the
 * dialog lists: the viewer in the channel, and at least one server they can
 * connect. Otherwise the entry is not drawn at all (no greyed item).
 */
export function useMemberConnectRows(channel: MemberConnectChannel | null | undefined): { available: boolean; rows: MemberConnectRow[] } {
  const servers = useServerStore((s) => s.servers);
  const currentServerId = useServerStore((s) => s.current?.id ?? null);
  const rows = memberConnectRows(channel, servers, currentServerId);
  return { available: rows.some((row) => row.state === "eligible"), rows };
}

/**
 * A public channel takes no member's server (#16635). The servers of the
 * viewer's that Connect your servers would let them choose once it is
 * private (the same rule: owner or admin, not the host, not connected, no
 * community server), so the invite dialog can still offer the link and the
 * dialog say to make the channel private first (cindyz, #wg-rbac:#127).
 * Empty for any other channel.
 */
export function useMemberConnectRowsOncePrivate(channel: MemberConnectChannel | null | undefined): MemberConnectRow[] {
  const servers = useServerStore((s) => s.servers);
  const currentServerId = useServerStore((s) => s.current?.id ?? null);
  if (channel?.type !== "channel") return [];
  return memberConnectRows({ ...channel, type: "private" }, servers, currentServerId).filter((row) => row.state === "eligible");
}

/** What ConnectYourServersDialog takes besides its close, for a caller that opens it itself. */
export interface MemberConnectDialogEntry {
  channelId: string;
  /** Without its #. */
  channelName: string;
  channelType: "joint" | "private";
  hostName: string;
  guest: boolean;
  rows: MemberConnectRow[];
}

/**
 * The Guest's way in from Add member (cindyz): a Guest of the host bound to
 * this channel can't add members, so Add member opens Connect your servers
 * instead, with a create-a-server action. Null for anyone else, and where the
 * channel takes no member's server; the rows may be empty (the dialog's empty
 * list, plus create). The server enforces who may connect.
 */
export function useGuestConnectEntry(channel: MemberConnectChannel | null | undefined): MemberConnectDialogEntry | null {
  const current = useServerStore((s) => s.current);
  const { rows } = useMemberConnectRows(channel);
  if (current?.role !== "guest" || !isMemberConnectChannel(channel, current.id)) return null;
  // A Guest is bound to the host's copy: only there is this the host.
  if (channel.type === "joint" && channel.jointRole !== "host") return null;
  const hostName = channel.type === "joint"
    ? channel.jointServers?.find((server) => server.role === "host")?.serverName || current.name
    : current.name;
  return { channelId: channel.id, channelName: channel.name, channelType: channel.type === "joint" ? "joint" : "private", hostName, guest: true, rows };
}

/**
 * A server of the viewer's at the free plan's one external channel (design v4
 * F): it can't connect until it is upgraded. `canUpgrade`: the viewer owns it
 * (Upgrade); otherwise they ask an owner. `owners`: who can.
 */
export interface MemberConnectLimit {
  atLimit: boolean;
  canUpgrade: boolean;
  owners: ServerOwnerRef[];
}

type ConnectMyServersList = { servers?: Array<{ id: string; atLimit?: boolean; canUpgrade?: boolean; owners?: ServerOwnerRef[] }> };

const NO_LIMITS: ReadonlyMap<string, MemberConnectLimit> = new Map();

/**
 * GET /channels/:id/connect-my-servers: the viewer's servers as the server
 * lists them for this channel, each with the free plan's limit. Read while
 * the dialog is open; the rows stay the ones derived here (memberConnectRows)
 * and take each server's limit from it. An older server has no such route
 * (404), and nothing is at its limit until Connect is refused, as before.
 * `enabled` false: not read (a public channel, which the route refuses).
 */
export function useMemberConnectLimits(channelId: string, enabled = true): ReadonlyMap<string, MemberConnectLimit> {
  const [limits, setLimits] = useState<{ channelId: string; byServer: ReadonlyMap<string, MemberConnectLimit> } | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    api.get<ConnectMyServersList>(`/channels/${channelId}/connect-my-servers`)
      .then(({ data }) => {
        if (!live || !Array.isArray(data?.servers)) return;
        const byServer = new Map(data.servers.filter((server) => typeof server.id === "string").map((server) => [server.id, {
          atLimit: server.atLimit === true,
          canUpgrade: server.canUpgrade === true,
          owners: Array.isArray(server.owners) ? server.owners : [],
        }]));
        setLimits({ channelId, byServer });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [channelId, enabled]);
  return limits?.channelId === channelId ? limits.byServer : NO_LIMITS;
}

/** POST /channels/:id/connect-my-servers: each chosen server's outcome. */
export async function connectMyServers(channelId: string, serverIds: string[]): Promise<ServerConnectOutcome[]> {
  const { data } = await api.post<{ servers: ServerConnectOutcome[] }>(`/channels/${channelId}/connect-my-servers`, { serverIds });
  return data.servers;
}

/**
 * POST /channels/:id/connect-new-server: create a server (the caller its
 * owner, as POST /api/servers takes a name and slug) and connect it, answered
 * as connect-my-servers plus the new server's id. A refusal after the server
 * exists names it (apiErrorServerId): the caller keeps it.
 */
export async function connectNewServer(channelId: string, input: { name: string; slug: string }): Promise<{ serverId: string; servers: ServerConnectOutcome[] }> {
  const { data } = await api.post<{ serverId: string; servers: ServerConnectOutcome[] }>(`/channels/${channelId}/connect-new-server`, input);
  return data;
}

// ── What a refusal says ──
// The server's sentence (its codes only picked wording, #wg-ax:#13 P3), else
// a short local line by status. Values for the local lines: {channel} (with #).

type Refused = Extract<ServerConnectOutcome, { state: "refused" }>;

/**
 * A whole request refused. `closed`: the route is gone for this viewer.
 * refusal-ok: by status, a 403 or 404 (the flag off, not in the channel) closes
 * the form, and 429 is "too many tries"; channel_archived (listed) closes the
 * host's form too.
 */
function connectRequestError(err: unknown, closed: boolean): RefusalMessage & { closed: boolean } {
  const status = apiErrorStatus(err);
  const gone = status === 403 || status === 404;
  const id: MessageId = gone ? "channel.memberConnect.error.notAllowed" : status === 429 ? "externalInvite.error.tooManyAttempts" : "serverConnectRequest.error.generic";
  // A closed form says so in its own words: the route's "not found" reads oddly beside the channel.
  return { text: gone ? null : refusalSentenceOf(err), id, upgrade: false, closed: gone || closed };
}

export function memberConnectRequestError(err: unknown): RefusalMessage & { closed: boolean } {
  return connectRequestError(err, false);
}

/** The same for the host's own connect (POST /channels/:id/external-connect-servers, the host's owner or admin on a public channel, #wg-rbac:#127). */
export function hostConnectRequestError(err: unknown): RefusalMessage & { closed: boolean } {
  return connectRequestError(err, listedCodeOf(err) === "channel_archived");
}

/** One chosen server's refusal: its sentence, said for that server (the caller names it). */
export function connectRefusalMessage(outcome: Refused): RefusalMessage {
  return approverErrorMessage(refusalAsError(outcome), { id: outcome.serverId });
}

/**
 * After a refusal, how the row reads: chosen again only where trying again
 * could help. already_connected (listed) is connected; refusal-ok: a 403 for
 * one server is "you may not connect it" (no longer its owner or admin).
 */
export function memberConnectRefusalRowState(outcome: Refused): MemberConnectRowState | null {
  if (outcome.code === "already_connected") return "connected";
  if (outcome.status === 403) return "notAdmin";
  return null;
}

// ── Who connected a row, while this page lives ──
// The channel's server list carries no "connected by"; a server the viewer
// just connected says so on its row until the page reloads.

const connectedByYou = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();
const NO_IDS: ReadonlySet<string> = new Set();

export function markConnectedByYou(channelId: string, serverIds: readonly string[]): void {
  if (serverIds.length === 0) return;
  connectedByYou.set(channelId, new Set([...(connectedByYou.get(channelId) ?? NO_IDS), ...serverIds]));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useConnectedByYou(channelId: string): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => connectedByYou.get(channelId) ?? NO_IDS, () => NO_IDS);
}

export function resetConnectedByYouForTests(): void {
  connectedByYou.clear();
}
