import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { Badge, Button, Card, Spinner, Step, Steps, Text, helperText } from "@botiverse/raft-ui";
import type { FeishuBridgeConnectRequest, FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { useStatusRecheck } from "../../hooks/useStatusRecheck";
import Banner from "../ui/Banner";
import {
  BuildAppStep,
  CallbackStep,
  ConnectionDetails,
  ConnectStep,
  DisconnectButton,
  ReplaceCredentials,
} from "./FeishuBridgeCardSteps";
import {
  FEISHU_BRIDGE_CALLBACK_POLL_MS,
  FEISHU_BRIDGE_STEPS,
  FEISHU_BRIDGE_STEP_LABEL_ID,
  FEISHU_BRIDGE_PAIR_RESULT_ID,
  feishuBridgeStage,
  feishuBridgeStepNumber,
} from "./feishuBridgeSetup";
import {
  feishuBridgeErrorMessageId,
  feishuBridgeRefusalCode,
  feishuBridgeRetryAfterSeconds,
  isFeishuBridgeAccessRefused,
  isFeishuBridgeAuthorityRefused,
  isFeishuBridgeStaleForm,
} from "./feishuBridgeProvisioningApi";
import type { FeishuBridgeCredentialReplacement, FeishuBridgePairRef, FeishuBridgeProvisioningClient } from "./feishuBridgeProvisioningApi";
import { FeishuBridgeDeliveries } from "./FeishuBridgeDeliveries";
import { FeishuBridgePairs } from "./FeishuBridgePairs";
import { FeishuBridgeStatus } from "./FeishuBridgeStatus";
import type { FeishuBridgeRaftChannel } from "./FeishuBridgePairs";

// Settings › IM bridges › Feishu (design "飞书 bridge MVP" 1.1-1.3): build the
// app in Feishu, enter its credentials, add the callback URL, then the
// connection. Owners and admins change it; members read the connection;
// guests never reach the page. Credentials are write-only: the inputs are
// cleared as soon as a form is submitted, and nothing ever reads them back.

type Connection = NonNullable<FeishuBridgeProvisioningResponse["connection"]>;

/** What the card says went wrong. `fromCheck`: a failed manual read, cleared by the next good one. */
type CardError = { id: MessageId; minutes?: number; fromCheck?: boolean };

/** The connection a form or a confirmation was opened for (registration and connection epoch, as F2 checks them). */
type ConnectionRef = { registrationId: string; connectionEpoch: number };

function refOf(connection: Connection | null): ConnectionRef | null {
  return connection ? { registrationId: connection.registrationId, connectionEpoch: connection.connectionEpoch } : null;
}

function sameConnection(ref: ConnectionRef, connection: Connection | null): boolean {
  return connection !== null && ref.registrationId === connection.registrationId && ref.connectionEpoch === connection.connectionEpoch;
}

/** Long enough for the server's own Feishu-free read; a read must settle for the recheck hook to go on. */
const LOAD_TIMEOUT_MS = 15_000;

const NO_CHANNELS: readonly FeishuBridgeRaftChannel[] = [];
const NO_SCOPES: readonly string[] = [];

export function FeishuBridgeCard({ canManage, client, channels = NO_CHANNELS, onShownChange, healthReason = null }: {
  canManage: boolean;
  client: FeishuBridgeProvisioningClient;
  /** The server's Raft channels a pair can use (public and private). */
  channels?: readonly FeishuBridgeRaftChannel[];
  /**
   * Told whenever the connection the card shows changes (set up, reconnected, replaced, disconnected), as an opaque
   * key: a page that shows more of the same connection reads again then (IM bridges' connection page).
   */
  onShownChange?: (key: string, connection: ConnectionRef | null) => void;
  /**
   * What the IM bridges overview says is wrong with this connection (`permission_missing`, …): the Status block keeps
   * a problem it knows when the card's own details can't be read, and tells a member about it.
   */
  healthReason?: string | null;
}) {
  const { formatMessage } = useIntl();
  const [response, setResponse] = useState<FeishuBridgeProvisioningResponse | null>(null);
  /** ②: scopes the connected app was last seen to lack, and files given up lately (managers; read after each shown read). */
  const [missingScopes, setMissingScopes] = useState<readonly string[]>([]);
  const [unsentFiles, setUnsentFiles] = useState(0);
  /** The read of ② failed: the Status block says its details couldn't be loaded, with Try again. */
  const [notesFailed, setNotesFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // A read was refused for want of access: nothing of the connection is shown any more.
  const [accessLost, setAccessLost] = useState(false);
  const [error, setError] = useState<CardError | null>(null);
  const [busy, setBusy] = useState(false);
  const [setupStep, setSetupStep] = useState<"build" | "credentials">("build");
  // The connection the Replace form and the Disconnect confirmation were opened for: each shows only
  // while that is still the connection, and acts on that connection only (peng #74).
  const [replacingFor, setReplacingFor] = useState<ConnectionRef | null>(null);
  const [confirmingFor, setConfirmingFor] = useState<ConnectionRef | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  // What the last change said about each pair, under its row (F6b): an enable's result, a refused resume.
  const [pairNotes, setPairNotes] = useState<ReadonlyMap<string, MessageId>>(() => new Map());
  // Pairs an enable found in an external group, at the epoch it saw: kept across later changes and reads
  // until that pair is observed again (it moves on, or a newer enable of it answers otherwise; peng #74).
  const [externalAt, setExternalAt] = useState<ReadonlyMap<string, number>>(() => new Map());
  // Until when preflight and enable wait after their own 429; credential forms keep their own wait.
  const [pairChecksBlocked, setPairChecksBlocked] = useState<{ until: number; minutes: number } | null>(null);
  // No longer an owner or admin, as the server said (a refused change, or a read answering `member`):
  // managing stops until a read made after every change says otherwise. A change's own answer never
  // lifts it (peng #74).
  const [authorityRefused, setAuthorityRefused] = useState(false);
  // "You can no longer manage this Feishu connection" over the member view, until closed (Kirby #74).
  const [demotedNotice, setDemotedNotice] = useState(false);
  // Until when credential forms wait after a 429 (the server's Retry-After).
  const [blockedUntil, setBlockedUntil] = useState<number | null>(null);
  // Reads: bumped when a change starts and again when it ends, so a read sent at any point before a
  // change finished answers for an older state and is dropped (a poll or a focus check that lands after
  // Disconnect never shows the connection again).
  const readGeneration = useRef(0);
  // Changes: the latest one started; only its answer is shown.
  const latestChange = useRef(0);
  // Reads, numbered as they start: an answer older than one already shown is dropped, so the first read,
  // a poll, a focus check and the read after a refused change never overwrite a newer answer (peng #74).
  const readsStarted = useRef(0);
  const readShown = useRef(0);
  // Reads and changes out at the same time: a read that overlapped a change may have seen the state
  // before the change committed, so only its news of lost authority is believed, and a fresh read
  // follows the change.
  const readsOut = useRef(0);
  const changesOut = useRef(0);
  const readOverlappedChange = useRef(false);
  const managingNow = useRef(false);

  // The connection shown, as a key: a change of it (set up, verified, reconnected, replaced, needing reauthorization,
  // gone) is told to `onShownChange` once, when the answer that changed it is shown.
  const onShownChangeRef = useRef(onShownChange);
  useEffect(() => {
    onShownChangeRef.current = onShownChange;
  }, [onShownChange]);
  const shownKey = useRef<string | null>(null);
  // Each read of ② is numbered: only the latest one's answer is kept, so a slow earlier Try again never overwrites a
  // later answer (peng).
  const notesStarted = useRef(0);
  // Whose details ② are shown: they belong to one registration and epoch, never to the next connection (peng).
  const detailsFor = useRef<string | null>(null);
  const show = useCallback((value: FeishuBridgeProvisioningResponse | null) => {
    setResponse(value);
    const connection = value?.connection ?? null;
    const owner = connection ? `${connection.registrationId}:${connection.connectionEpoch}` : null;
    if (owner !== detailsFor.current) {
      // Another connection: the previous one's details go at once; until its own arrive, the Status block says
      // what the overview knows.
      detailsFor.current = owner;
      // A read of the previous connection's details still out is dropped when it answers.
      notesStarted.current += 1;
      setMissingScopes([]);
      setUnsentFiles(0);
      setNotesFailed(false);
    }
    const key = connection
      ? `${connection.registrationId}:${connection.connectionEpoch}:${connection.installState}:${connection.callbackVerifiedAt ? "verified" : "unverified"}`
      : "none";
    if (key === shownKey.current) return;
    shownKey.current = key;
    onShownChangeRef.current?.(key, refOf(connection));
  }, []);

  /** The server says this person no longer manages the connection: the manager parts go at once. */
  const demote = useCallback(() => {
    if (managingNow.current) setDemotedNotice(true);
    setAuthorityRefused(true);
    setReplacingFor(null);
    setConfirmingFor(null);
  }, []);

  /**
   * ② for the read numbered `order`: only the newest shown read's answer is kept. Best effort: a failed read shows
   * no banner on the card; the Status block says its details couldn't be loaded.
   */
  const readNotes = useCallback((order: number) => {
    notesStarted.current += 1;
    const mine = notesStarted.current;
    const current = () => notesStarted.current === mine && readShown.current === order;
    void Promise.resolve().then(() => client.outboundNotes())
      .then((notes) => {
        if (!current()) return;
        setMissingScopes(notes.missingScopes);
        setUnsentFiles(notes.unsentFiles.reduce((total, entry) => total + entry.files, 0));
        setNotesFailed(false);
      })
      .catch(() => {
        if (current()) setNotesFailed(true);
      });
  }, [client]);
  const readNotesAgain = useCallback(() => readNotes(readShown.current), [readNotes]);

  const load = useCallback(async (kind: "initial" | "manual" | "auto") => {
    const generation = readGeneration.current;
    readsStarted.current += 1;
    const order = readsStarted.current;
    readsOut.current += 1;
    if (changesOut.current > 0) readOverlappedChange.current = true;
    const newest = () => order > readShown.current;
    const afterEveryChange = () => readGeneration.current === generation;
    try {
      const value = await client.load({ timeoutMs: LOAD_TIMEOUT_MS });
      if (!newest()) return;
      if (!afterEveryChange()) {
        if (value.viewer !== "manager") demote();
        return;
      }
      readShown.current = order;
      show(value);
      if (value.viewer === "manager" && value.connection) {
        readNotes(order);
      } else {
        setMissingScopes([]);
        setUnsentFiles(0);
        setNotesFailed(false);
      }
      // Pair notes describe the state they were made for; a fresh read replaces it.
      setPairNotes(new Map());
      setLoadFailed(false);
      setAccessLost(false);
      if (value.viewer === "manager") setAuthorityRefused(false);
      else demote();
      setError((shown) => (shown?.fromCheck ? null : shown));
    } catch (cause) {
      if (!newest()) return;
      if (isFeishuBridgeAccessRefused(cause)) {
        // Refused outright (believed even from a read that overlapped a change): drop the connection,
        // its forms and any open confirmation.
        readShown.current = order;
        show(null);
        setReplacingFor(null);
        setConfirmingFor(null);
        setAuthorityRefused(true);
        setAccessLost(true);
        return;
      }
      if (!afterEveryChange()) return;
      // A passing failure keeps what the card shows; the first read has nothing to keep.
      if (kind === "initial") setLoadFailed(true);
      else if (kind === "manual") setError({ id: feishuBridgeErrorMessageId(cause), fromCheck: true });
    } finally {
      readsOut.current -= 1;
    }
  }, [client, demote, readNotes, show]);

  useEffect(() => {
    void load("initial");
  }, [load]);
  const recheckLoad = useCallback((manual: boolean) => load(manual ? "manual" : "auto"), [load]);

  const stage = response ? feishuBridgeStage(response, setupStep) : null;
  const managing = canManage && response?.viewer === "manager" && !authorityRefused;
  useEffect(() => {
    managingNow.current = managing;
  }, [managing]);
  const { checking, recheck } = useStatusRecheck({
    check: recheckLoad,
    waiting: stage?.kind === "callback",
    intervalMs: FEISHU_BRIDGE_CALLBACK_POLL_MS,
    enabled: managing && stage?.kind === "callback",
  });

  /**
   * `explain`: the caller's own place for a refusal (a pair's row, the enable button); true means it was
   * said there and the card shows no banner for it.
   */
  const mutate = useCallback(async (
    run: () => Promise<FeishuBridgeProvisioningResponse>,
    explain?: (cause: unknown) => boolean,
  ): Promise<boolean> => {
    latestChange.current += 1;
    const mine = latestChange.current;
    readGeneration.current += 1;
    changesOut.current += 1;
    if (readsOut.current > 0) readOverlappedChange.current = true;
    setBusy(true);
    setError(null);
    setPairNotes(new Map());
    let readAgain = false;
    let done = false;
    try {
      const value = await run();
      if (latestChange.current === mine) show(value);
      done = true;
    } catch (cause) {
      const retryAfter = feishuBridgeRetryAfterSeconds(cause);
      if (explain?.(cause)) {
        // Said where it belongs.
      } else if (retryAfter && feishuBridgeRefusalCode(cause) === "feishu_pair_check_rate_limited") {
        // Preflight and enable wait on their own; the credential forms stay usable (peng #74).
        setPairChecksBlocked({ until: Date.now() + retryAfter * 1000, minutes: Math.max(1, Math.ceil(retryAfter / 60)) });
      } else if (retryAfter) {
        // Whole minutes, at least 1 (Kirby #74).
        setError({ id: "settings.feishuBridge.error.rateLimitedFor", minutes: Math.max(1, Math.ceil(retryAfter / 60)) });
        setBlockedUntil(Date.now() + retryAfter * 1000);
      } else {
        setError({ id: feishuBridgeErrorMessageId(cause) });
      }
      // No longer an owner or admin: the manager parts go, a notice says so instead of the error,
      // and a read shows what this person may see now.
      if (isFeishuBridgeAuthorityRefused(cause)) {
        demote();
        setError(null);
      }
      // A form made for a state that is gone, or a refused authority: show the state as it is now.
      readAgain = isFeishuBridgeStaleForm(cause) || isFeishuBridgeAuthorityRefused(cause);
    } finally {
      readGeneration.current += 1;
      changesOut.current -= 1;
      if (latestChange.current === mine) setBusy(false);
    }
    // A read overlapped this change: read again once nothing is out, so the card ends on the truth.
    if (changesOut.current === 0 && readOverlappedChange.current) {
      readOverlappedChange.current = false;
      readAgain = true;
    }
    if (readAgain) void load("auto");
    return done;
  }, [demote, load, show]);

  useEffect(() => {
    if (pairChecksBlocked === null) return;
    const timer = setTimeout(() => setPairChecksBlocked(null), Math.max(0, pairChecksBlocked.until - Date.now()));
    return () => clearTimeout(timer);
  }, [pairChecksBlocked]);

  // The credential forms wait out a 429 (Retry-After), then open again.
  useEffect(() => {
    if (blockedUntil === null) return;
    const timer = setTimeout(() => setBlockedUntil(null), Math.max(0, blockedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [blockedUntil]);

  const connection = response?.connection ?? null;
  const replacing = replacingFor !== null && sameConnection(replacingFor, connection);
  const confirming = confirmingFor !== null && sameConnection(confirmingFor, connection);
  // A form or confirmation whose connection changed under it closes and says so (Kirby #74).
  const changedUnderForm = (replacingFor !== null && !replacing) || (confirmingFor !== null && !confirming);
  const blocked = blockedUntil !== null;
  const dismissDisconnected = useCallback(() => setDisconnected(false), []);
  const dismissDemoted = useCallback(() => setDemotedNotice(false), []);
  const dismissError = useCallback(() => setError(null), []);
  const dismissChanged = useCallback(() => {
    setReplacingFor(null);
    setConfirmingFor(null);
  }, []);
  const showCredentials = useCallback(() => { setError(null); setSetupStep("credentials"); }, []);
  const showBuild = useCallback(() => { setError(null); setSetupStep("build"); }, []);
  const openReplace = useCallback(() => { setError(null); setReplacingFor(refOf(connection)); }, [connection]);
  const cancelReplace = useCallback(() => setReplacingFor(null), []);
  const openDisconnect = useCallback(() => setConfirmingFor(refOf(connection)), [connection]);
  const confirmOpenChange = useCallback((open: boolean) => { if (!open) setConfirmingFor(null); }, []);
  const channelNames = useMemo(() => new Map(channels.map((channel) => [channel.id, channel.name])), [channels]);
  // The deliveries list or a decision was refused for want of authority: managing stops and a read says what now.
  const deliveriesRefused = useCallback(() => {
    demote();
    void load("auto");
  }, [demote, load]);
  const connect = useCallback(async (fields: FeishuBridgeConnectRequest) => {
    const done = await mutate(() => client.connect(fields));
    // A new connection: the last one's disconnect notice no longer applies.
    if (done) setDisconnected(false);
    return done;
  }, [client, mutate]);
  const replace = useCallback(async (replacement: FeishuBridgeCredentialReplacement) => {
    // The connection the form was opened for, never a newer one.
    const target = replacingFor;
    if (!target) return false;
    const done = await mutate(() => client.replaceCredentials(target, replacement));
    if (done) setReplacingFor(null);
    return done;
  }, [client, replacingFor, mutate]);
  const pair = useCallback(
    (input: { raftChannelId: string; feishuChatId: string }) => mutate(() => client.pair(input)),
    [client, mutate],
  );
  const changePair = useCallback(
    (change: "unpair" | "pause" | "resume", target: FeishuBridgePairRef) => mutate(
      () => client.changePair(change, target),
      // A resume refused because the bot isn't in the group (or that couldn't be checked) is said under the pair.
      (cause) => {
        const code = feishuBridgeRefusalCode(cause);
        if (change !== "resume" || (code !== "feishu_bot_not_in_chat" && code !== "feishu_membership_unverified")) return false;
        setPairNotes(new Map([[target.bindingId, feishuBridgeErrorMessageId(cause)]]));
        return true;
      },
    ),
    [client, mutate],
  );
  const enable = useCallback(async (targets: FeishuBridgePairRef[]) => {
    if (!connection) return false;
    const request = {
      expectedRegistrationId: connection.registrationId,
      expectedConnectionEpoch: connection.connectionEpoch,
      pairs: targets.map((target) => ({ bindingId: target.bindingId, expectedBindingEpoch: target.bindingEpoch })),
    };
    return mutate(async () => {
      const answer = await client.enable(request);
      const asked = new Map(request.pairs.map((entry) => [entry.bindingId, entry.expectedBindingEpoch]));
      setExternalAt((current) => {
        const next = new Map(current);
        for (const entry of answer.results) {
          if (entry.result === "external") next.set(entry.bindingId, asked.get(entry.bindingId)!);
          else next.delete(entry.bindingId);
        }
        return next;
      });
      setPairNotes(new Map(answer.results.flatMap((entry) => {
        const id = FEISHU_BRIDGE_PAIR_RESULT_ID[entry.result];
        return id ? [[entry.bindingId, id] as const] : [];
      })));
      return answer.provisioning;
    });
  }, [client, connection, mutate]);
  const disconnect = useCallback(async () => {
    // The connection the confirmation was opened for, never a newer one.
    const target = confirmingFor;
    setConfirmingFor(null);
    if (!target) return;
    if (await mutate(() => client.disconnect(target))) {
      setSetupStep("build");
      setDisconnected(true);
    }
  }, [client, confirmingFor, mutate]);

  if (accessLost) {
    return (
      <Banner intent="warning" density="lg" withIcon title={formatMessage({ id: "settings.feishuBridge.title" })} data-testid="feishu-bridge-access-lost">
        {formatMessage({ id: "settings.feishuBridge.error.accessLost" })}
      </Banner>
    );
  }

  if (!response) {
    if (loadFailed) {
      return (
        <Banner intent="warning" density="lg" withIcon title={formatMessage({ id: "settings.feishuBridge.title" })} data-testid="feishu-bridge-load-failed">
          {formatMessage({ id: "settings.feishuBridge.error.loadFailed" })}
        </Banner>
      );
    }
    return (
      <Card className="flex items-center gap-2 p-4 text-callout text-foreground">
        <Spinner size="sm" aria-hidden />
        {formatMessage({ id: "settings.feishuBridge.loading" })}
      </Card>
    );
  }

  const railStep = stage ? feishuBridgeStepNumber(stage, response.pairs) : null;
  const showRail = managing && railStep !== null;

  return (
    <Card render={<section />} className="stack-y-4 p-4" data-testid="feishu-bridge-card" aria-labelledby="feishu-bridge-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="feishu-bridge-title" className="text-headline text-foreground">{formatMessage({ id: "settings.feishuBridge.title" })}</h3>
        </div>
        {!managing && (
          <Badge appearance="soft" variant="muted">{formatMessage({ id: "settings.feishuBridge.readOnly" })}</Badge>
        )}
      </div>

      {showRail && railStep !== null && (
        <Steps current={railStep} aria-label={formatMessage({ id: "settings.feishuBridge.progress" })}>
          {FEISHU_BRIDGE_STEPS.map((step) => (
            <Step key={step} title={formatMessage({ id: FEISHU_BRIDGE_STEP_LABEL_ID[step] })} />
          ))}
        </Steps>
      )}

      {/* The connection's problems as one Status block after the setup steps (v3 §2.1). */}
      {connection && (
        <FeishuBridgeStatus
          manager={managing}
          // The installation's state, never the form's: opening Replace credentials changes nothing yet (peng 18667 #1).
          reauthRequired={connection.installState === "reauth_required"}
          canReplace={!replacing}
          missingScopes={managing ? missingScopes : NO_SCOPES}
          unsentFiles={managing ? unsentFiles : 0}
          notesFailed={managing && notesFailed}
          permissionMissing={healthReason === "permission_missing"}
          busy={busy}
          onReplaceCredentials={openReplace}
          onReadAgain={readNotesAgain}
        />
      )}

      {disconnected && (
        <Banner
          intent="info"
          density="sm"
          withIcon
          title={formatMessage({ id: "settings.feishuBridge.disconnected.title" })}
          onClose={dismissDisconnected}
          closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-disconnected"
        >
          {formatMessage({ id: "settings.feishuBridge.disconnected.body" })}
        </Banner>
      )}

      {changedUnderForm && (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          onClose={dismissChanged}
          closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-connection-changed"
        >
          {formatMessage({ id: "settings.feishuBridge.connectionChanged" })}
        </Banner>
      )}

      {demotedNotice && !managing && (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          onClose={dismissDemoted}
          closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-demoted"
        >
          {formatMessage({ id: "settings.feishuBridge.demoted" })}
        </Banner>
      )}

      {error && (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          onClose={dismissError}
          closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-error"
        >
          {error.minutes ? formatMessage({ id: error.id }, { minutes: error.minutes }) : formatMessage({ id: error.id })}
        </Banner>
      )}

      {!connection && !managing && (
        <Text.Sans variant="muted" className="block">
          {helperText(formatMessage({ id: "settings.feishuBridge.notConnected" }), { why: "recovery", about: "Feishu connection" })}
        </Text.Sans>
      )}

      {managing && stage?.kind === "setup" && stage.step === "build" && (
        <BuildAppStep onContinue={showCredentials} />
      )}

      {managing && stage?.kind === "setup" && stage.step === "credentials" && (
        <ConnectStep
          busy={busy}
          blocked={blocked}
          onBack={showBuild}
          onConnect={connect}
        />
      )}

      {managing && connection && stage?.kind === "callback" && (
        <CallbackStep connection={connection} checking={checking} onRecheck={recheck} />
      )}

      {connection && (stage?.kind === "connected" || stage?.kind === "callback") && (
        <ConnectionDetails connection={connection} managing={managing} />
      )}

      {connection && (stage?.kind === "connected" || (stage?.kind === "callback" && response.pairs.length > 0)) && (
        <FeishuBridgePairs
          key={`${connection.registrationId}:${connection.connectionEpoch}`}
          pairs={response.pairs}
          managing={managing}
          busy={busy}
          outboundReady={response.outboundReady ?? false}
          channels={channels}
          client={client}
          notes={pairNotes}
          externalAt={externalAt}
          /* While Feishu re-verifies the callback (new keys): existing pairs keep their controls; pairing more
             and enabling wait (Kirby #74). */
          canAddPairs={stage?.kind === "connected"}
          enableBlockedMinutes={pairChecksBlocked?.minutes ?? null}
          onPair={pair}
          onChangePair={changePair}
          onEnable={enable}
        />
      )}

      {managing && connection && (stage?.kind === "connected" || (stage?.kind === "callback" && response.pairs.length > 0)) && (
        <FeishuBridgeDeliveries
          key={`deliveries:${connection.registrationId}:${connection.connectionEpoch}`}
          client={client}
          channelNames={channelNames}
          revision={response}
          onAuthorityLost={deliveriesRefused}
        />
      )}

      {managing && connection && replacing && (
        <ReplaceCredentials
          busy={busy}
          blocked={blocked}
          onCancel={cancelReplace}
          onReplace={replace}
        />
      )}

      {managing && connection && !replacing && (
        <div className="flex flex-wrap justify-end gap-2" data-testid="feishu-bridge-connection-actions">
          {connection.installState !== "reauth_required" && (
            <Button size="md" variant="outline" disabled={busy} onClick={openReplace}>
              {formatMessage({ id: "settings.feishuBridge.replace.open" })}
            </Button>
          )}
          <DisconnectButton busy={busy} open={confirming} onOpen={openDisconnect} onOpenChange={confirmOpenChange} onConfirm={disconnect} />
        </div>
      )}
    </Card>
  );
}
