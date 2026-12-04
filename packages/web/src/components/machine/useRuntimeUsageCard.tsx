import {
  clearClockInterval,
  clearClockTimeout,
  currentTimeMs,
  getRuntimeDisplayName,
  runtimeAuthRuntimeFor,
  runtimeAuthSignsInPerProvider,
  setClockInterval,
  setClockTimeout,
} from "@botiverse/raft-shared";
import type { RuntimeAccountUsageProvider, RuntimeAuthSignedInProvider, RuntimeLimitResetIdempotencyKey } from "@botiverse/raft-shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { useMachineRuntimeReadiness } from "../../utils/readinessCopy";
import { RUNTIME_ACCOUNT_USAGE_CLIENT_REFRESH_COOLDOWN_MS } from "../../utils/runtimeAccountUsageClient";
import type {
  RuntimeAccountUsageClient,
  RuntimeAccountUsageReadResult,
} from "../../utils/runtimeAccountUsageClient";
import { runtimeAuthStatusOf, runtimeUpdateOf } from "../../utils/runtimeAuthClient";
import type { RuntimeAuthClient } from "../../utils/runtimeAuthClient";
import { RuntimeProviderConnectDialog } from "../../features/computer/RuntimeProviderConnectDialog";
import { RuntimeSignInDialog } from "../../features/computer/RuntimeSignInDialog";
import { PiSignInDialog } from "../../features/computer/PiSignInDialog";
import { RuntimeSignOutDialog } from "../../features/computer/RuntimeSignOutDialog";
import { RuntimeLimitResetDialog } from "../../features/computer/RuntimeLimitResetDialog";
import { limitResetNoteMessageId, limitResetOutcomeIsSettled } from "../../features/computer/limitResetOutcome";
import type { RuntimeLimitResetOutcome } from "../../features/computer/limitResetOutcome";
import { forgetLimitResetAttemptKey, limitResetAttemptKey } from "../../features/computer/limitResetAttemptKey";
import { useClaudeLimitResets } from "../../features/computer/useClaudeLimitResets";
import { useOfferedRuntimeUpgrade } from "../../features/computer/useRuntimeUpgrade";
import { hasProviderKey } from "./runtimeProviderKey";
import { useRuntimeAuthView } from "./useRuntimeAuthView";
import { RuntimeUsageSurface } from "./RuntimeUsageSurface";
import type { SurfaceAuth, SurfaceCheckState, SurfaceLimitReset, SurfaceUsageCheck } from "./RuntimeUsageSurface";
import { usageOnCredits } from "./runtimeUsageCredits";
import { limitResetOffer } from "./limitResetOffer";

const POST_REFRESH_READ_DELAY_MS = 1_200;
/** About the server's relay budget for a usage read (25 s): how long a reading the Computer took can take to land. */
const FOLLOW_UP_MAX_READ_ATTEMPTS = 21;
/** How often an open card redraws "Updated 8m ago" and whether Check again is due. */
const CARD_CLOCK_MS = 10_000;

/**
 * #587 site 6: a usage snapshot younger than the refresh window (2 minutes,
 * the client's and the server's) needs no check, so the card offers none.
 * Older, stale or missing, a check is due: the card checks on its own when it
 * opens or the tab comes back, and offers Check again.
 */
export function usageCheckDue(result: RuntimeAccountUsageReadResult | null, nowMs: number): boolean {
  if (result === null || result.state === "unsupported") return false;
  if (result.snapshot === null || result.state === "stale") return true;
  const collectedAtMs = Date.parse(result.snapshot.collectedAt);
  return Number.isNaN(collectedAtMs) || nowMs - collectedAtMs >= RUNTIME_ACCOUNT_USAGE_CLIENT_REFRESH_COOLDOWN_MS;
}

export interface RuntimeUsageCardSubject {
  runtimeId: string;
  /** Null for a runtime with no usage to read (Qoder): the card shows its sign-in alone. */
  provider: RuntimeAccountUsageProvider | null;
  runtimeVersion?: string | null;
  serverId: string;
  machineId: string;
  client: RuntimeAccountUsageClient;
  authClient: RuntimeAuthClient;
}

export type RuntimeUsageCardProps = Omit<RuntimeUsageCardSubject, "client" | "authClient"> & {
  client?: RuntimeAccountUsageClient;
  authClient?: RuntimeAuthClient;
};

/**
 * The usage card's own state for one runtime on one Computer: the cached
 * snapshot (read on mount), the check the card runs by itself when it opens
 * or the tab comes back with a snapshot over 2 minutes old (`stale_or_missing`:
 * not waited for, no spinner; quiet reads pick up its answer), the manual
 * Check again (`manual`: waits for the Computer's answer or a timeout), and
 * the sign-in state with its dialogs. Every place that shows the card (the runtime chip, a rack meter,
 * the rack's list of cards) draws it from here, so they all behave alike.
 */
export function useRuntimeUsageCard({
  runtimeId,
  provider,
  runtimeVersion,
  serverId,
  machineId,
  client,
  authClient,
  visible,
  onClose,
  onAuthDialog,
}: RuntimeUsageCardSubject & {
  /** The card is on screen: only then does it check by itself, and its "Updated …" clock run. */
  visible: boolean;
  /** The card's close button; a card without one has no close of its own. */
  onClose?: () => void;
  /** A sign-in or sign-out dialog takes over from the card. */
  onAuthDialog?: () => void;
}) {
  const authRuntime = runtimeAuthRuntimeFor(runtimeId);
  const readiness = useMachineRuntimeReadiness(machineId, runtimeId);
  const { view: authView, reread: rereadAuth } = useRuntimeAuthView(authClient, serverId, machineId, authRuntime !== null);
  const authStatus = authRuntime ? runtimeAuthStatusOf(authView, authRuntime) : null;
  const [authDialog, setAuthDialog] = useState<"signIn" | "signOut" | "connectProvider" | "limitReset" | null>(null);
  /** The one provider a per-provider runtime's (Pi's) Sign Out is for. */
  const [signOutProvider, setSignOutProvider] = useState<RuntimeAuthSignedInProvider | null>(null);
  const perProvider = authRuntime !== null && runtimeAuthSignsInPerProvider(authRuntime);
  const { formatMessage } = useIntl();
  // The subject a limit-reset key or note belongs to: another Computer or
  // provider in the same card never inherits either. The attempt's key
  // (limitResetAttemptKey) is kept while its outcome is unknown, so a retry
  // sends it again and never spends a second reset.
  const limitResetSubject = `${serverId}\0${machineId}\0${provider ?? ""}`;
  const [limitResetNote, setLimitResetNote] = useState<{ subject: string; text: string } | null>(null);
  const [limitResetTarget, setLimitResetTarget] = useState<{ subject: string; key: RuntimeLimitResetIdempotencyKey; account: string | null; resets: number } | null>(null);
  const [result, setResult] = useState<RuntimeAccountUsageReadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // The manual check's state, for the subject it belongs to (as the limit-reset
  // note): another Computer or provider in the same card starts idle.
  const [checkEntry, setCheckEntry] = useState<{ subject: string; state: SurfaceCheckState }>({ subject: limitResetSubject, state: "idle" });
  const checkState = checkEntry.subject === limitResetSubject ? checkEntry.state : "idle";
  // Read by the automatic check, which must not start one while a manual one is in flight.
  const checkEntryRef = useRef(checkEntry);
  const currentCheckState = useCallback(
    () => (checkEntryRef.current.subject === limitResetSubject ? checkEntryRef.current.state : "idle"),
    [limitResetSubject],
  );
  const setCheckState = useCallback((next: SurfaceCheckState) => {
    const entry = { subject: limitResetSubject, state: next };
    checkEntryRef.current = entry;
    setCheckEntry(entry);
  }, [limitResetSubject]);
  // Ends a manual check of `subject` that lost its card to another subject (or
  // unmount) before its answer: coming back to it never finds it still spinning.
  const settleCheckFor = useCallback((subject: string) => {
    if (checkEntryRef.current.subject !== subject || checkEntryRef.current.state === "idle") return;
    const entry = { subject, state: "idle" as const };
    checkEntryRef.current = entry;
    setCheckEntry((prev) => (prev.subject === subject ? entry : prev));
  }, []);
  // A manual check's answer flashes the "Updated …" line, even when nothing changed.
  const [answerFlash, setAnswerFlash] = useState(0);
  // The open card's clock: "Updated 8m ago" moves on, and Check again appears
  // once the snapshot is 2 minutes old.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!visible) return;
    const ticker = setClockInterval(() => setClockTick((tick) => tick + 1), CARD_CLOCK_MS);
    return () => clearClockInterval(ticker);
  }, [visible]);
  const rereadTimerRef = useRef<ReturnType<typeof setClockTimeout> | null>(null);
  const mountedRef = useRef(true);
  const pollGenerationRef = useRef(0);
  const subjectGenerationRef = useRef(0);

  // The snapshot shown, for the reads that wait for a newer one.
  const shownCollectedAt = result?.snapshot?.collectedAt;
  const shownCollectedAtRef = useRef(shownCollectedAt);
  useEffect(() => { shownCollectedAtRef.current = shownCollectedAt; }, [shownCollectedAt]);

  const readSnapshot = useCallback(async (subjectGeneration = subjectGenerationRef.current) => {
    if (!provider) return null;
    setLoading(true);
    setLoadError(false);
    try {
      const next = await client.read(serverId, machineId, provider);
      if (mountedRef.current && subjectGenerationRef.current === subjectGeneration) {
        // A newer reading, however it came: a manual check's "timed out",
        // "failed" or "Computer offline" no longer describes what is shown.
        const outcome = currentCheckState();
        if (
          next.snapshot !== null
          && next.snapshot.collectedAt !== shownCollectedAtRef.current
          && (outcome === "timeout" || outcome === "failed" || outcome === "computer_offline")
        ) setCheckState("idle");
        setResult(next);
      }
      return next;
    } catch {
      if (mountedRef.current && subjectGenerationRef.current === subjectGeneration) setLoadError(true);
      return null;
    } finally {
      if (mountedRef.current && subjectGenerationRef.current === subjectGeneration) setLoading(false);
    }
  }, [client, currentCheckState, machineId, provider, serverId, setCheckState]);

  /**
   * Reads the server's cache until a snapshot newer than `replacing` lands: a
   * check the Computer took answers through the server's cache, not to this
   * request. `manual`: a Check again waiting on a check already running (the
   * server's cooldown) or an older server's `requested`; it ends as a timeout
   * when nothing lands (a failed read counts as one more try). `quiet` (the
   * card's own check, a sign-in): no state either way; the new snapshot simply
   * replaces the old one. A manual wait that loses its subject is settled.
   */
  const startFollowUpReads = useCallback((
    subjectGeneration: number,
    replacing: string | undefined,
    mode: "manual" | "quiet" | "signIn",
  ) => {
    const subject = limitResetSubject;
    const generation = ++pollGenerationRef.current;
    let attempt = 0;
    // Another subject took the card (or it unmounted), or a newer wait replaced this one.
    const superseded = () => {
      if (!mountedRef.current || subjectGenerationRef.current !== subjectGeneration) {
        if (mode === "manual") settleCheckFor(subject);
        return true;
      }
      return pollGenerationRef.current !== generation;
    };

    const scheduleNext = () => {
      if (superseded()) return;
      if (attempt >= FOLLOW_UP_MAX_READ_ATTEMPTS) {
        if (mode === "manual") setCheckState("timeout");
        return;
      }
      if (rereadTimerRef.current) clearClockTimeout(rereadTimerRef.current);
      rereadTimerRef.current = setClockTimeout(() => {
        rereadTimerRef.current = null;
        attempt += 1;
        if (provider) client.invalidate(serverId, machineId, provider);
        void readSnapshot(subjectGeneration).then((next) => {
          if (superseded()) return;
          if (next && next.snapshot !== null && next.snapshot.collectedAt !== replacing) {
            if (mode === "manual") {
              setCheckState("idle");
              setAnswerFlash((flash) => flash + 1);
            }
            return;
          }
          scheduleNext();
        });
      }, POST_REFRESH_READ_DELAY_MS);
    };

    scheduleNext();
  }, [client, limitResetSubject, machineId, provider, readSnapshot, serverId, setCheckState, settleCheckFor]);

  // The card's own check (`stale_or_missing`): the server answers 202 at
  // once and the Computer's reading lands in its cache, so nothing waits on
  // it and nothing spins. Only an offline Computer is worth saying.
  const requestBackgroundRefresh = useCallback(async (subjectGeneration: number, replacing: string | undefined) => {
    if (!provider) return;
    try {
      const refresh = await client.refresh(serverId, machineId, provider, "stale_or_missing");
      if (!mountedRef.current || subjectGenerationRef.current !== subjectGeneration) return;
      if (currentCheckState() === "checking") return;
      if (refresh.state === "computer_offline") {
        setCheckState("computer_offline");
        return;
      }
      if (refresh.state === "requested" || refresh.state === "cooldown") {
        if (refresh.state === "requested" && currentCheckState() === "computer_offline") setCheckState("idle");
        startFollowUpReads(subjectGeneration, replacing, "quiet");
      }
    } catch {
      // A check nobody asked for that failed: the card stays as it was, Check again still offered.
    }
  }, [client, currentCheckState, machineId, provider, serverId, setCheckState, startFollowUpReads]);

  useEffect(() => {
    const subjectGeneration = ++subjectGenerationRef.current;
    mountedRef.current = true;
    void readSnapshot(subjectGeneration);
    return () => {
      mountedRef.current = false;
      subjectGenerationRef.current += 1;
      pollGenerationRef.current += 1;
      if (rereadTimerRef.current) clearClockTimeout(rereadTimerRef.current);
    };
  }, [readSnapshot]);

  // #587 site 6: check when the card opens, and when the tab comes back while
  // it is open, if the snapshot is over 2 minutes old (or stale, or missing).
  // Never on a timer: each check makes the Computer ask the provider, which
  // limits it. The client's 2-minute window keeps it to one check at a time.
  const autoCheck = useCallback(async () => {
    if (!provider) return;
    const subjectGeneration = subjectGenerationRef.current;
    const next = await readSnapshot(subjectGeneration);
    if (!next || !mountedRef.current || subjectGenerationRef.current !== subjectGeneration) return;
    if (currentCheckState() === "checking" || !usageCheckDue(next, currentTimeMs())) return;
    await requestBackgroundRefresh(subjectGeneration, next.snapshot?.collectedAt);
  }, [currentCheckState, provider, readSnapshot, requestBackgroundRefresh]);
  useEffect(() => {
    if (!visible) return;
    void autoCheck();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void autoCheck();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [autoCheck, visible]);

  // Check again (`manual`): one "Checking…" until the Computer's answer or the
  // server's timeout. A timeout keeps the old numbers and says so, with Retry;
  // an offline Computer gets no button (pressing would not help).
  const refresh = useCallback(async () => {
    if (!provider) return;
    const subject = limitResetSubject;
    const subjectGeneration = subjectGenerationRef.current;
    const replacing = shownCollectedAtRef.current;
    pollGenerationRef.current += 1;
    setCheckState("checking");
    const lostSubject = () => {
      if (mountedRef.current && subjectGenerationRef.current === subjectGeneration) return false;
      settleCheckFor(subject);
      return true;
    };
    try {
      const next = await client.refresh(serverId, machineId, provider, "manual");
      if (lostSubject()) return;
      // A `fresh` result carries the snapshot itself (the client has already
      // written it into the read cache): show it in place. A newer snapshot
      // that wants the account signed in again replaces the old numbers.
      if (next.state === "fresh") {
        if (next.snapshot) {
          setLoadError(false);
          setResult({ state: "fresh", snapshot: next.snapshot });
          setCheckState("idle");
          setAnswerFlash((flash) => flash + 1);
        } else {
          setCheckState("timeout");
        }
        return;
      }
      if (next.state === "timeout") setCheckState("timeout");
      else if (next.state === "computer_offline") setCheckState("computer_offline");
      else if (next.state === "unsupported") setCheckState("idle");
      // A check already running (the server's cooldown) or an older server's
      // `requested`: wait for the snapshot it brings.
      else startFollowUpReads(subjectGeneration, replacing, "manual");
    } catch {
      if (!lostSubject()) setCheckState("failed");
    }
  }, [client, limitResetSubject, machineId, provider, serverId, setCheckState, settleCheckFor, startFollowUpReads]);
  const handleRefresh = useCallback(() => {
    setLimitResetNote(null);
    void refresh();
  }, [refresh]);
  // Raft's own read failed with nothing shown: Retry reads again, and checks
  // as opening the card does if what it reads is old.
  const handleRetryRead = useCallback(() => {
    if (provider) client.invalidate(serverId, machineId, provider);
    void autoCheck();
  }, [autoCheck, client, machineId, provider, serverId]);

  // A sign-in that just succeeded: the server asks the Computer for fresh
  // usage (relayRuntimeAuthLogin), so read again until a snapshot newer than
  // the one shown lands, rather than keep showing the signed-out one until
  // the next refresh (#oar-raft:#52).
  // A manual check already waiting for a newer snapshot covers it: never cut that wait short.
  const handleSignedIn = useCallback(() => {
    if (provider === "antigravity" || currentCheckState() === "checking") return;
    startFollowUpReads(subjectGenerationRef.current, shownCollectedAtRef.current, "signIn");
  }, [currentCheckState, provider, startFollowUpReads]);

  // The account whose reset the button spends (Codex reports one account):
  // the Computer's default one, never an agent's own folder's (`agentIds`).
  // Claude's resets are used by kind (useClaudeLimitResets), never through this kind-less action.
  const resetAccount = provider && provider !== "claude" && result && result.snapshot !== null
    ? result.snapshot.accounts.find((account) => account.agentIds === undefined && (account.limitResetsAvailable ?? 0) > 0) ?? null
    : null;
  const openLimitReset = useCallback(() => {
    if (!resetAccount) return;
    // Fixed for the dialog's life: the usage read after an outcome may change the count under it.
    setLimitResetTarget({
      subject: limitResetSubject,
      key: limitResetAttemptKey(limitResetSubject),
      account: resetAccount.maskedLabel ?? resetAccount.displayName ?? null,
      resets: resetAccount.limitResetsAvailable ?? 0,
    });
    onAuthDialog?.();
    setAuthDialog("limitReset");
  }, [limitResetSubject, onAuthDialog, resetAccount]);
  // Never assume the limits recovered: show the usage the Computer read
  // right after the redeem, or read it again.
  const showUsageAfterReset = useCallback((outcome: RuntimeLimitResetOutcome) => {
    if (!provider) return;
    if (outcome.snapshot) {
      client.storeSnapshot(serverId, machineId, provider, outcome.snapshot);
      pollGenerationRef.current += 1;
      setLoadError(false);
      setResult({ state: "fresh", snapshot: outcome.snapshot });
      setCheckState("idle");
    } else {
      void refresh();
    }
  }, [client, machineId, provider, refresh, serverId, setCheckState]);
  const handleLimitResetOutcome = useCallback((outcome: RuntimeLimitResetOutcome) => {
    if (limitResetOutcomeIsSettled(outcome.result)) forgetLimitResetAttemptKey(limitResetSubject);
    const noteId = outcome.result ? limitResetNoteMessageId(outcome.result) : null;
    setLimitResetNote(noteId ? { subject: limitResetSubject, text: formatMessage({ id: noteId }) } : null);
    showUsageAfterReset(outcome);
  }, [formatMessage, limitResetSubject, showUsageAfterReset]);
  const canActOnRuntimes = authView?.canAct === true && authView.availability === "ok";
  const noteClaude = useCallback((text: string) => setLimitResetNote({ subject: limitResetSubject, text }), [limitResetSubject]);
  // Claude limit resets by kind (claude_limit_reset_v2): the card's actions and their dialogs.
  const claude = useClaudeLimitResets({
    serverId, machineId, provider, result, authView, authStatus, canActOnRuntimes,
    limitResetSubject, authClient, onAuthDialog, refresh, showUsageAfterReset, onNote: noteClaude,
  });

  const surfaceLimitReset = useMemo<SurfaceLimitReset | null>(() => {
    if (!resetAccount || !canActOnRuntimes || authStatus?.kind === "logged_out") return null;
    const offer = limitResetOffer(resetAccount);
    return offer ? { primary: offer.primary, onUse: openLimitReset, onCredits: usageOnCredits(resetAccount) && resetAccount.windows.some((window) => window.status === "limit_reached") } : null;
  }, [authStatus?.kind, canActOnRuntimes, openLimitReset, resetAccount]);
  const note = limitResetNote?.subject === limitResetSubject ? limitResetNote.text : null;
  // The dialog takes over from the card: close the card so it does not float above it.
  const openSignIn = useCallback(() => {
    onAuthDialog?.();
    setAuthDialog("signIn");
  }, [onAuthDialog]);
  const openSignOut = useCallback(() => {
    onAuthDialog?.();
    setSignOutProvider(null);
    setAuthDialog("signOut");
  }, [onAuthDialog]);
  const openSignOutProvider = useCallback((target: RuntimeAuthSignedInProvider) => {
    onAuthDialog?.();
    setSignOutProvider(target);
    setAuthDialog("signOut");
  }, [onAuthDialog]);
  const openConnectProvider = useCallback(() => {
    onAuthDialog?.();
    setAuthDialog("connectProvider");
  }, [onAuthDialog]);
  const closeAuthDialog = useCallback(() => setAuthDialog(null), []);
  const surfaceUpgrade = useOfferedRuntimeUpgrade(authClient, serverId, machineId, authRuntime, authView);
  const surfaceAuth = useMemo<SurfaceAuth | null>(
    () => (authRuntime && authView
      ? { runtime: authRuntime, status: authStatus, view: authView, onSignIn: openSignIn, onSignOut: openSignOut, onConnectProvider: openConnectProvider, onSignOutProvider: openSignOutProvider, upgrade: surfaceUpgrade, update: runtimeUpdateOf(authView, authRuntime) }
      : null),
    [authRuntime, authStatus, authView, openConnectProvider, openSignIn, openSignOut, openSignOutProvider, surfaceUpgrade],
  );

  const checkDue = usageCheckDue(result, currentTimeMs());
  const check = useMemo<SurfaceUsageCheck>(() => ({
    state: checkState,
    due: checkDue,
    answerFlash,
    onCheck: handleRefresh,
    onRetryRead: handleRetryRead,
  }), [answerFlash, checkDue, checkState, handleRefresh, handleRetryRead]);
  const surface = (
    <RuntimeUsageSurface
      runtimeId={runtimeId}
      provider={provider}
      runtimeVersion={runtimeVersion}
      result={result}
      loading={loading}
      loadError={loadError}
      check={check}
      onClose={onClose}
      auth={surfaceAuth}
      runtimeName={getRuntimeDisplayName(runtimeId)}
      limitReset={surfaceLimitReset}
      claudeLimitReset={claude.surface}
      note={note}
      readiness={readiness}
    />
  );
  const authDialogs = authRuntime ? (
    <>
      {authDialog === "signIn" && perProvider && (
        <PiSignInDialog
          serverId={serverId}
          machineId={machineId}
          runtimeId={runtimeId}
          runtime={authRuntime}
          client={authClient}
          onClose={closeAuthDialog}
        />
      )}
      {authDialog === "signIn" && !perProvider && (
        <RuntimeSignInDialog
          serverId={serverId}
          machineId={machineId}
          runtimeId={runtimeId}
          runtime={authRuntime}
          client={authClient}
          onClose={closeAuthDialog}
          onSignedIn={handleSignedIn}
        />
      )}
      {authDialog === "signOut" && (!perProvider || signOutProvider) && (
        <RuntimeSignOutDialog
          serverId={serverId}
          machineId={machineId}
          runtimeId={runtimeId}
          runtime={authRuntime}
          client={authClient}
          onClose={closeAuthDialog}
          {...(perProvider && signOutProvider ? { provider: signOutProvider } : {})}
        />
      )}
      {authDialog === "connectProvider" && (
        <RuntimeProviderConnectDialog
          serverId={serverId}
          machineId={machineId}
          runtimeId={runtimeId}
          runtime={authRuntime}
          client={authClient}
          onClose={closeAuthDialog}
        />
      )}
      {authDialog === "limitReset" && provider && limitResetTarget?.subject === limitResetSubject && (
        <RuntimeLimitResetDialog
          serverId={serverId}
          machineId={machineId}
          runtimeId={runtimeId}
          provider={provider}
          account={limitResetTarget.account}
          resetsAvailable={limitResetTarget.resets}
          idempotencyKey={limitResetTarget.key}
          client={authClient}
          onOutcome={handleLimitResetOutcome}
          onClose={closeAuthDialog}
        />
      )}
      {claude.dialogs}
    </>
  ) : null;
  // Signed out on the Computer; a provider-key runtime's presence-only "not configured" does not count,
  // nor Pi with no stored sign-in (a key in the environment or its models.json may still serve it).
  const signedOut = authStatus?.kind === "logged_out" && authRuntime !== null && !hasProviderKey(authRuntime) && !perProvider;
  return { result, authRuntime, authStatus, signedOut, readSnapshot, rereadAuth, surface, authDialogs };
}
