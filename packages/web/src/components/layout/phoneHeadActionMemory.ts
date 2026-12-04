import type { ServerFeatureFlagState } from "../../store/serverFeatureFlags";

// What `mobile_phone_header_action_v0` said the last time it was read on a server, so that while it is read again a
// phone's conversation head draws the button it had instead of Search turning into Tasks under the finger (Jasper,
// #proj-raft-ui:#306). One entry per (user, server): `slock:phoneHeadAction:{userId}:{serverId}` = the variant, or ""
// for the flag off (or on with no variant).

type PhoneHeadActionStorage = Pick<Storage, "getItem" | "setItem">;

const STORAGE_PREFIX = "slock:phoneHeadAction";

function getDefaultStorage(): PhoneHeadActionStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function phoneHeadActionStorageKey(userId: string, serverId: string): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(userId)}:${encodeURIComponent(serverId)}`;
}

/** The variant last read here ("" for off); null when never read here (or unreadable). */
export function readPhoneHeadAction(
  userId: string | null | undefined,
  serverId: string | null | undefined,
  storage?: PhoneHeadActionStorage,
): string | null {
  const target = storage ?? getDefaultStorage();
  if (!userId || !serverId || !target) return null;
  try {
    return target.getItem(phoneHeadActionStorageKey(userId, serverId));
  } catch {
    return null;
  }
}

export function writePhoneHeadAction(
  userId: string | null | undefined,
  serverId: string | null | undefined,
  variant: string,
  storage?: PhoneHeadActionStorage,
): void {
  const target = storage ?? getDefaultStorage();
  if (!userId || !serverId || !target) return;
  const key = phoneHeadActionStorageKey(userId, serverId);
  try {
    if (target.getItem(key) !== variant) target.setItem(key, variant);
  } catch {
    // Storage can be unavailable in private/embedded browser contexts.
  }
}

/**
 * The variant a phone's head goes by: the flag's once read (null: off, or on with none), and until then the one
 * remembered for this server. `pending`: still loading with nothing remembered, so the head leaves its one button's
 * place empty rather than draw Search and swap it. A read that failed (`undetermined`) is not remembered and does not
 * replace what is: the remembered variant stands, else the flag reads off (Search).
 */
export function phoneHeadVariant(
  state: ServerFeatureFlagState,
  variant: string | null,
  remembered: string | null,
): { variant: string | null; pending: boolean } {
  if (state === "enabled") return { variant, pending: false };
  if (state === "disabled") return { variant: null, pending: false };
  if (remembered !== null) return { variant: remembered || null, pending: false };
  return { variant: null, pending: state === "loading" };
}
