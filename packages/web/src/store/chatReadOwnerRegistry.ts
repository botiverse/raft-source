/**
 * Leaf registry of mounted chat panels (both main window and companion object
 * windows). Kept separate from `chatReadOwner.ts` so `messageStore` and
 * `companionMessageAutoRead` can inspect mounted panels without importing
 * `chatReadOwner`'s hand-back helper (avoiding a store module cycle).
 */
export interface ChatReadOwner {
  channelId: string;
  ownerDocument?: Document;
  ownsMainWindow?: boolean;
  isNearBottom: () => boolean;
  /** Opens this panel's window again, as its own channel load does. */
  reopen: () => void;
}

const owners: ChatReadOwner[] = [];

export function addChatReadOwner(owner: ChatReadOwner): void {
  owners.push(owner);
}

export function removeChatReadOwner(owner: ChatReadOwner): boolean {
  const index = owners.indexOf(owner);
  if (index < 0) return false;
  owners.splice(index, 1);
  return true;
}

export function hasMainChatReadOwnerForChannel(channelId: string): boolean {
  return owners.some((owner) => owner.channelId === channelId && owner.ownsMainWindow !== false);
}

export function findLastMainChatReadOwner(): ChatReadOwner | undefined {
  for (let i = owners.length - 1; i >= 0; i -= 1) {
    const owner = owners[i];
    if (owner && owner.ownsMainWindow !== false) return owner;
  }
  return undefined;
}

export function hasMountedChatPanel(
  channelId: string,
  options?: { companionOnly?: boolean },
): boolean {
  return owners.some(
    (owner) =>
      owner.channelId === channelId
      && (!options?.companionOnly || owner.ownsMainWindow === false),
  );
}

export function findMountedChatReadOwners(
  channelId: string,
  options?: { companionOnly?: boolean },
): ChatReadOwner[] {
  const matches: ChatReadOwner[] = [];
  for (let i = owners.length - 1; i >= 0; i -= 1) {
    const owner = owners[i];
    if (!owner || owner.channelId !== channelId) continue;
    if (options?.companionOnly && owner.ownsMainWindow !== false) continue;
    matches.push(owner);
  }
  return matches;
}
