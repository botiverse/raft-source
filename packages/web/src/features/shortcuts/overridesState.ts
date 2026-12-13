// The shortcuts a person changed (#proj-frontend:#37), as the dispatcher and every hint read them: the account's
// `shortcutOverrides` (shared shortcutOverrides.ts; PATCH /auth/me), only the commands they changed, written with
// `mod`.
//
// shortcutAccountBridge.ts publishes each account authStore holds here (publishShortcutUser), so this module imports
// no store and the registry's pure parts stay importable without one.

import { useSyncExternalStore } from "react";
import { normalizeShortcutOverrides } from "@botiverse/raft-shared";
import type { StoredShortcutCombo, StoredShortcutOverrides } from "@botiverse/raft-shared";
import type { ShortcutCombo } from "../../utils/keyboardShortcuts";

/** Command id → its shortcuts, for the commands the person changed; [] = left without a shortcut. */
export type ShortcutOverrides = Readonly<Record<string, readonly ShortcutCombo[]>>;

/** What of the account this reads. */
export interface ShortcutUser {
  shortcutOverrides?: StoredShortcutOverrides | null;
}

export function comboOfStored(stored: StoredShortcutCombo): ShortcutCombo {
  const combo: ShortcutCombo = { key: stored.key };
  if (stored.mod) combo.mod = true;
  if (stored.ctrl) combo.ctrl = true;
  if (stored.alt) combo.alt = true;
  if (stored.shift) combo.shift = true;
  return combo;
}

const cache = new WeakMap<object, ShortcutOverrides>();
export const NO_SHORTCUT_OVERRIDES: ShortcutOverrides = Object.freeze({});

/**
 * Commands the app had and removed. Unlike an id the app doesn't know (a newer build's, kept), a change to one of
 * these is dropped when read, so the next save (any change, Reset all included) writes it out of the account.
 * `assistant-otter`: the personal assistant's otter (#proj-assistant:#41).
 */
export const RETIRED_SHORTCUT_COMMAND_IDS: ReadonlySet<string> = new Set(["assistant-otter"]);

/** The person's changes on `user` (ids the app doesn't know are kept here and ignored where read; retired ones dropped). */
export function overridesOf(user: ShortcutUser | null | undefined): ShortcutOverrides {
  if (!user) return NO_SHORTCUT_OVERRIDES;
  const cached = cache.get(user);
  if (cached) return cached;
  const { shortcutOverrides } = user;
  const result: Record<string, readonly ShortcutCombo[]> = {};
  for (const [id, combos] of Object.entries(normalizeShortcutOverrides(shortcutOverrides))) {
    if (!RETIRED_SHORTCUT_COMMAND_IDS.has(id)) result[id] = combos.map(comboOfStored);
  }
  const frozen = Object.freeze(result);
  cache.set(user, frozen);
  return frozen;
}

let current: ShortcutOverrides = NO_SHORTCUT_OVERRIDES;
const listeners = new Set<() => void>();

/** authStore calls this with each account it holds (null when signed out). */
export function publishShortcutUser(user: ShortcutUser | null | undefined): void {
  const next = overridesOf(user);
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** The changes in effect now (outside React: the dispatcher, element handlers). */
export function currentShortcutOverrides(): ShortcutOverrides {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The changes in effect, for a component. */
export function useShortcutOverrides(): ShortcutOverrides {
  return useSyncExternalStore(subscribe, currentShortcutOverrides, currentShortcutOverrides);
}
