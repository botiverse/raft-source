import { create } from "zustand";
import type { ChannelAdminBasis, ChannelRole, ServerCapability } from "@botiverse/raft-shared";
import { sameJsonData } from "../utils/sameJsonData";
import { registerServerReset } from "./serverResetRegistry";

/**
 * The viewer's own authority on one channel: what the server says this person
 * may do there. It is per viewer, so it never rides a channel row: a
 * `channel:updated` row is broadcast to a room and carries none of it, and
 * keeping both in one row let a bare row hide or drop it (a connected
 * server's owner lost Add member in a joint channel, #wg-rbac:#132).
 */
export interface ChannelAuthority {
  role: ChannelRole | null;
  adminBasis: ChannelAdminBasis;
  capabilities: Partial<Record<ServerCapability, boolean>>;
  /**
   * The viewer's membership row's `authority_revision`; null: no membership
   * row. It only orders role changes of one membership row (it starts again
   * at 1 after a leave and re-join), so answers are not ordered by it.
   */
  revision: number | null;
}

/** What the readers see: loading until a per-viewer answer has said. */
export type ChannelAuthorityView = { status: "loading" } | ({ status: "known" } & ChannelAuthority);

export const LOADING_CHANNEL_AUTHORITY: ChannelAuthorityView = Object.freeze({ status: "loading" });

/** The wire fields a per-viewer channel answer carries (GET /channels, GET /channels/:id, POST /channels). */
export interface ChannelAuthorityWireFields {
  channelRole?: ChannelRole | null;
  channelAdminBasis?: ChannelAdminBasis;
  channelCapabilities?: Partial<Record<ServerCapability, boolean>>;
  channelAuthorityRevision?: number | null;
}

export const CHANNEL_AUTHORITY_WIRE_FIELDS = [
  "channelRole",
  "channelAdminBasis",
  "channelCapabilities",
  "channelAuthorityRevision",
] as const satisfies ReadonlyArray<keyof ChannelAuthorityWireFields>;

interface StoredAuthority {
  authority: ChannelAuthority;
  /** The patch clock (channelDomain nextPatchSeq) its request took when it started. */
  observedSeq: number;
}

interface ChannelAuthorityState {
  byChannel: Record<string, StoredAuthority>;
}

export const useChannelAuthorityStore = create<ChannelAuthorityState>(() => ({ byChannel: {} }));

/**
 * The authority a per-viewer answer row carries, or null when it carries none
 * (a broadcast row, a PATCH answer, a DM list row): the server always sends a
 * `channelCapabilities` object with it.
 */
export function readChannelAuthority(row: ChannelAuthorityWireFields): ChannelAuthority | null {
  const capabilities = row.channelCapabilities;
  if (!capabilities || typeof capabilities !== "object") return null;
  return {
    role: row.channelRole ?? null,
    adminBasis: row.channelAdminBasis ?? null,
    capabilities,
    revision: typeof row.channelAuthorityRevision === "number" ? row.channelAuthorityRevision : null,
  };
}

/**
 * Stores what per-viewer answers said, each as of `observedSeq`, the patch
 * clock its request took when it started. An answer whose request started
 * before the stored one's is older and is refused (#239's rule for rows).
 * Rows without authority are skipped.
 */
export function writeChannelAuthorityAnswers(
  rows: ReadonlyArray<ChannelAuthorityWireFields & { id: string }>,
  observedSeq: number,
): void {
  useChannelAuthorityStore.setState((state) => {
    let byChannel = state.byChannel;
    for (const row of rows) {
      const authority = readChannelAuthority(row);
      if (!authority) continue;
      const stored = byChannel[row.id];
      if (stored && stored.observedSeq > observedSeq) continue;
      if (stored && stored.observedSeq === observedSeq && sameJsonData(stored.authority, authority)) continue;
      if (byChannel === state.byChannel) byChannel = { ...byChannel };
      byChannel[row.id] = {
        authority: stored && sameJsonData(stored.authority, authority) ? stored.authority : authority,
        observedSeq,
      };
    }
    return byChannel === state.byChannel ? state : { byChannel };
  });
}

/**
 * Whether a `channel:authority-updated` at `revision` says more than what is
 * stored: nothing stored, no membership row stored (a null revision is below
 * every number), or a lower revision. Equal or higher: already known (a
 * redelivered outbox event).
 */
export function authorityRevisionIsNewer(channelId: string, revision: number): boolean {
  const stored = useChannelAuthorityStore.getState().byChannel[channelId];
  if (!stored) return true;
  return stored.authority.revision === null || stored.authority.revision < revision;
}

export function selectChannelAuthority(state: ChannelAuthorityState, channelId: string | null | undefined): StoredAuthority["authority"] | undefined {
  return channelId ? state.byChannel[channelId]?.authority : undefined;
}

const NO_CAPABILITIES: Partial<Record<ServerCapability, boolean>> = Object.freeze({});

/** What the server said yes and no to; nothing while loading. */
export function knownCapabilities(view: ChannelAuthorityView): Partial<Record<ServerCapability, boolean>> {
  return view.status === "known" ? view.capabilities : NO_CAPABILITIES;
}

/** Any of these lets the viewer manage the channel (its settings entry, `canManageChannels`). */
export const CHANNEL_MANAGE_ENTRY_CAPABILITIES = [
  "editChannelMetadata",
  "changeChannelVisibility",
  "archiveChannels",
  "deleteChannels",
  "addChannelMembers",
  "removeChannelMembers",
  "changeChannelMemberRoles",
  "federateChannels",
] as const satisfies ReadonlyArray<ServerCapability>;

/** Whether the server said yes to `capability`; false while loading. */
export function authorityAllows(view: ChannelAuthorityView, capability: ServerCapability): boolean {
  return view.status === "known" && view.capabilities[capability] === true;
}

registerServerReset(() => useChannelAuthorityStore.setState({ byChannel: {} }));
