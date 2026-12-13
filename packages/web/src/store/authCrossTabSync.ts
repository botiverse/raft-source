import type { StoreApi, UseBoundStore } from "zustand";
import { disconnectSocket, updateSocketAuthFromStorage } from "../api/socket";
import { useAgentVoiceCallStore } from "../features/agent/agentVoiceCallStore";
import { notifyRootServerSignedOut } from "../host/serverViews";
import { nextAuthRestoreStateAfterExternalTokenSync } from "../utils/authRestoreMachine";
import type { AuthRestoreEvent, AuthRestoreState } from "../utils/authRestoreMachine";
import { authTokenSync } from "../utils/authTokenSync";
import { accessTokenSubject } from "../utils/hostAccessTokenSync";
import { forgetActionCardFormDrafts } from "./actionCardFormDrafts";
import { notifyVoiceDictationSessionCleared } from "./voiceDictationReusablePoolSignals";
import { useAnnouncementStore } from "./announcementStore";
import { forgetDrafts } from "./draftStorage";
import { resetActorResolve } from "./localTables/actorResolve";
import { forgetLocalUser } from "./localTables/persistence";
import { resetRwFreshness } from "./rwFreshness";
import { resetServerFeatureFlagsForSession } from "./serverFeatureFlags";
import { resetServerLabsSettingsForSession } from "./serverLabsSettingsStore";
import { useServerStore } from "./serverStore";

interface AuthCrossTabState {
  user: { id: string } | null;
  accessToken: string | null;
  refreshToken: string | null;
  initialized: boolean;
  restoreUnreachable: boolean;
  restoreRefusal: string | null;
  restoreState: AuthRestoreState;
  loadUser: () => Promise<void>;
}

// Monotonic epoch fencing in-flight `loadUser()` calls against superseding
// account switches, `setTokens`, sign-ins, and logouts.
let loadUserEpoch = 0;

export function bumpLoadUserEpoch(): number {
  loadUserEpoch += 1;
  return loadUserEpoch;
}

export function startLoadUserEpoch(getAccessToken: () => string | null): () => boolean {
  const epoch = bumpLoadUserEpoch();
  return () => epoch !== loadUserEpoch || !getAccessToken();
}

export function currentLoadUserEpoch(): number {
  return loadUserEpoch;
}

// Tracks the last signed-in person whose device/in-memory state has not yet
// been purged, so overwriting `accessToken` with an opaque (non-JWT) token
// while `user === null` (e.g. cold boot after `openServerFromDevice`) cannot
// make `signedInPersonId` forget who needs to be purged once `/auth/me` or
// `logout` resolves.
let lastUnpurgedPersonId: string | null = null;

export function noteUnpurgedPersonId(personId: string | null): void {
  if (personId !== null) {
    lastUnpurgedPersonId = personId;
  }
}

export function readPreviousPersonId(currentPersonId: string | null): string | null {
  if (currentPersonId !== null) {
    lastUnpurgedPersonId = currentPersonId;
    return currentPersonId;
  }
  return lastUnpurgedPersonId;
}

export function clearUnpurgedPersonId(nextPersonId: string | null = null): void {
  lastUnpurgedPersonId = nextPersonId;
}

/**
 * Clears in-memory server/session caches when switching directly from one
 * signed-in person to another without an intervening logout, so `HostIntegration`
 * sees `current` reset through `null`, `serverEpoch` advances (`clearCurrent`),
 * and `triggerServerReset()` clears conversation/channel stores.
 */
export function resetStoresForAccountSwitch(): void {
  disconnectSocket();
  useServerStore.getState().clearCurrent();
  useServerStore.setState({ servers: [], current: null, loading: true, serverUnreadCounts: {} });
  resetServerFeatureFlagsForSession();
  resetServerLabsSettingsForSession();
  resetActorResolve();
  useAnnouncementStore.getState().reset();
  resetRwFreshness();
}

/**
 * Purges all per-person in-memory and device caches for `previousPersonId`
 * when transitioning to another signed-in person without an explicit logout.
 */
export function purgePreviousAccountState(
  previousPersonId: string | null,
  nextPersonId: string | null = null,
): void {
  if (previousPersonId !== null) {
    resetStoresForAccountSwitch();
    notifyRootServerSignedOut();
  } else {
    useAnnouncementStore.getState().reset();
  }
  forgetLocalUser(previousPersonId);
  forgetDrafts(previousPersonId);
  forgetActionCardFormDrafts();
  notifyVoiceDictationSessionCleared("account_switch");
  clearUnpurgedPersonId(nextPersonId);
}

/**
 * Reconciles an authoritative user id (from `/auth/me` or a sign-in response)
 * against the previously known person: purges the prior person's caches once
 * if the account changed (covering opaque/non-JWT tokens whose subject wasn't
 * known until `/auth/me` answered), or leaves everything intact if identical.
 */
export function reconcileIncomingAccountId(
  current: { user: { id: string } | null; accessToken: string | null },
  nextUserId: string,
): void {
  const previousPersonId = readPreviousPersonId(current.user?.id ?? accessTokenSubject(current.accessToken));
  if (previousPersonId !== null && previousPersonId !== nextUserId) {
    purgePreviousAccountState(previousPersonId, nextUserId);
  } else {
    if (current.user?.id !== nextUserId) {
      useAnnouncementStore.getState().reset();
    }
    noteUnpurgedPersonId(nextUserId);
  }
}

/**
 * Prepares an explicit `setTokens(accessToken, refreshToken)` transition:
 * - Readable JWT `sub` mismatch purges the prior account immediately (`knownSwitch: true`).
 * - Opaque/non-JWT token (`nextSubject === null`) preserves `lastUnpurgedPersonId`
 *   so the caller's subsequent `loadUser()` reconciles `/auth/me` (`data.id`)
 *   against `previousSubject` and purges once if the account changed.
 */
export function reconcileStoredTokens(
  current: { user: { id: string } | null; accessToken: string | null },
  accessToken: string,
): boolean {
  bumpLoadUserEpoch();
  const previousSubject = readPreviousPersonId(current.user?.id ?? accessTokenSubject(current.accessToken));
  const nextSubject = accessTokenSubject(accessToken);
  const knownSwitch = nextSubject !== null && previousSubject !== nextSubject;
  if (knownSwitch) {
    purgePreviousAccountState(previousSubject, nextSubject);
  } else if (nextSubject !== null) {
    noteUnpurgedPersonId(nextSubject);
  }
  return knownSwitch;
}

/**
 * Synchronizes cross-tab / cross-view token updates and sign-outs for `useAuthStore`:
 * - Local `publish` calls (this page's own refresh coordinator):
 *   - Non-JWT / opaque tokens (`nextSubject === null`) or same-subject JWTs only
 *     sync the rotated token pair into store/socket state and never loop.
 *   - Readable JWT `sub` mismatch against a known `previousSubject` (e.g. this tab
 *     refreshed using another account's refresh token written to shared `localStorage`
 *     by another tab before its broadcast arrived) purges the prior account once and
 *     calls `loadUser()` once for the new account.
 * - External broadcasts / `storage` events from another tab or desktop server view:
 *   - Readable JWT `sub` mismatch immediately purges the prior account and loads the user.
 *   - Unparseable token (`nextSubject === null`) triggers `loadUser()` once when
 *     `accessToken` changed so `/auth/me` reconciles `data.id` against `previousSubject`.
 * - External `tokens-cleared` / cleared storage keys clear in-memory session state
 *   once and notify the desktop root page (`notifyRootServerSignedOut`).
 */
export function installAuthCrossTabSync<TState extends AuthCrossTabState>(
  useAuthStore: UseBoundStore<StoreApi<TState>>,
  signedInPersonId: (state: Pick<TState, "user" | "accessToken">) => string | null,
  transitionRestore: (current: AuthRestoreState, event: AuthRestoreEvent) => AuthRestoreState,
): void {
  let unverifiedLocalOpaqueToken: string | null = null;
  noteUnpurgedPersonId(signedInPersonId(useAuthStore.getState()));
  useAuthStore.subscribe((state) => {
    noteUnpurgedPersonId(signedInPersonId(state));
  });

  authTokenSync.subscribe((tokens, meta) => {
    const source = meta?.source ?? "external";
    const current = useAuthStore.getState();
    const accessTokenChanged = current.accessToken !== tokens.accessToken;
    const previousSubject = readPreviousPersonId(signedInPersonId(current));
    const nextSubject = accessTokenSubject(tokens.accessToken);
    const knownAccountSwitch = source === "local"
      ? nextSubject !== null && previousSubject !== null && previousSubject !== nextSubject
      : nextSubject !== null && previousSubject !== nextSubject;
    const needsSubjectVerification =
      source !== "local"
      && nextSubject === null
      && (accessTokenChanged || unverifiedLocalOpaqueToken === tokens.accessToken)
      && (previousSubject !== null || current.user === null);

    if (source === "local") {
      if (nextSubject === null && accessTokenChanged) {
        unverifiedLocalOpaqueToken = tokens.accessToken;
      } else if (nextSubject !== null) {
        unverifiedLocalOpaqueToken = null;
      }
    } else {
      unverifiedLocalOpaqueToken = null;
    }

    if (knownAccountSwitch || needsSubjectVerification) {
      bumpLoadUserEpoch();
    }
    if (knownAccountSwitch) {
      purgePreviousAccountState(previousSubject, nextSubject);
    } else if (nextSubject !== null) {
      noteUnpurgedPersonId(nextSubject);
    }

    useAuthStore.setState((state) => {
      if (
        !knownAccountSwitch
        && state.accessToken === tokens.accessToken
        && state.refreshToken === tokens.refreshToken
      ) {
        return state;
      }
      localStorage.setItem("slock_access_token", tokens.accessToken);
      localStorage.setItem("slock_refresh_token", tokens.refreshToken);
      updateSocketAuthFromStorage();
      return {
        ...state,
        ...(knownAccountSwitch ? { user: null } : {}),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        // New tokens from another tab: the refusal was this pair's, ask again.
        restoreRefusal: null,
        restoreState: knownAccountSwitch
          ? transitionRestore(state.restoreState, { type: "TOKENS_STORED" })
          : nextAuthRestoreStateAfterExternalTokenSync(state.restoreState),
      };
    });

    if (knownAccountSwitch || needsSubjectVerification) {
      void useAuthStore.getState().loadUser();
    }
  });

  authTokenSync.subscribeCleared(() => {
    const current = useAuthStore.getState();
    if (!current.user && !current.accessToken && !current.refreshToken) {
      clearUnpurgedPersonId(null);
      return;
    }
    const previousPersonId = readPreviousPersonId(signedInPersonId(current));
    bumpLoadUserEpoch();
    useAgentVoiceCallStore.getState().hangUp();
    useAgentVoiceCallStore.getState().close();
    resetStoresForAccountSwitch();
    forgetDrafts(previousPersonId);
    forgetActionCardFormDrafts();
    notifyVoiceDictationSessionCleared("cross_tab_logout");
    clearUnpurgedPersonId(null);
    useAuthStore.setState((state) => ({
      ...state,
      user: null,
      accessToken: null,
      refreshToken: null,
      initialized: true,
      restoreUnreachable: false,
      restoreRefusal: null,
      restoreState: transitionRestore(state.restoreState, { type: "LOGOUT" }),
    }));
    notifyRootServerSignedOut();
  });
}
