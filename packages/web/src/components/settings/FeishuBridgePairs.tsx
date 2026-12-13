import { ComboboxSelect } from "@botiverse/raft-ui/wip";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { useIntl } from "react-intl";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Checkbox,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { FEISHU_BRIDGE_PAIR_CHECK_LIMIT } from "@botiverse/raft-shared";
import type { FeishuBridgeChannelPair } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import FormField from "../ui/FormField";
import {
  FEISHU_BRIDGE_PAIR_STATUS_LABEL_ID,
  feishuBridgePairReasonId,
  feishuBridgePairResumable,
  feishuBridgePairStatus,
  isFeishuBridgePairPending,
} from "./feishuBridgeSetup";
import type { FeishuBridgePairStatus } from "./feishuBridgeSetup";
import type { FeishuBridgePairRef, FeishuBridgeProvisioningClient } from "./feishuBridgeProvisioningApi";

// Settings › IM bridges › Feishu, F6b (design "飞书 bridge MVP" 1.1 steps 4-5;
// task #botiverse-raft-IM-bridge:#74): pair a Raft channel with a group the bot
// is in (external groups are never listed), the pairs with their state, pause,
// resume and unpair, and the first enable of pairs waiting since pairing.

/** A Raft channel the person can pair (public or private, in this server). */
export interface FeishuBridgeRaftChannel {
  id: string;
  name: string;
}

type ChatsRead =
  | { kind: "idle" | "reading" | "failed" }
  | { kind: "read"; chats: Array<{ chatId: string; name: string | null; paired: boolean }> };

// "Waiting to enable" in the information tint: a muted badge would vanish on the row's own gray (Kirby #74).
const STATUS_BADGE: Record<FeishuBridgePairStatus, "success" | "information" | "warning" | "danger"> = {
  syncing: "success",
  pending: "information",
  paused: "warning",
  stuck: "danger",
};

interface FeishuBridgePairsProps {
  pairs: readonly FeishuBridgeChannelPair[];
  managing: boolean;
  busy: boolean;
  /** Whether Raft can send to Feishu yet: a first enable waits for it. */
  outboundReady: boolean;
  channels: readonly FeishuBridgeRaftChannel[];
  client: FeishuBridgeProvisioningClient;
  /** What the last change said about each pair (an enable's result, a refused resume), under its row. */
  notes: ReadonlyMap<string, MessageId>;
  /** Pairs an enable found in an external group, at the epoch it saw: not offered again while unchanged. */
  externalAt: ReadonlyMap<string, number>;
  /** False while Feishu re-verifies the callback: existing pairs keep their controls; pairing and enabling wait. */
  canAddPairs: boolean;
  /** Minutes until preflight and enable may run again after their own 429; null when they may. */
  enableBlockedMinutes: number | null;
  onPair: (input: { raftChannelId: string; feishuChatId: string }) => Promise<boolean>;
  onChangePair: (change: "unpair" | "pause" | "resume", pair: FeishuBridgePairRef) => Promise<boolean>;
  onEnable: (pairs: FeishuBridgePairRef[]) => Promise<boolean>;
}

/** The pairs; for an owner or admin also pairing, pair controls and the first enable. */
export function FeishuBridgePairs(props: FeishuBridgePairsProps) {
  return props.managing ? <ManagedPairs {...props} /> : <PairsView {...props} chats={IDLE} />;
}

const IDLE: ChatsRead = { kind: "idle" };

/** An owner's or admin's view: the groups' names and the pairing form need a read of Feishu's group list. */
function ManagedPairs(props: FeishuBridgePairsProps) {
  const { client } = props;
  const [chats, setChats] = useState<ChatsRead>(IDLE);

  const readChats = useCallback(async () => {
    setChats({ kind: "reading" });
    try {
      setChats({ kind: "read", chats: (await client.listChats()).chats });
    } catch {
      setChats({ kind: "failed" });
    }
  }, [client]);

  useEffect(() => {
    void readChats();
  }, [readChats]);

  return <PairsView {...props} chats={chats} onRetryChats={readChats} />;
}

function PairsView({
  pairs,
  managing,
  busy,
  outboundReady,
  channels,
  notes,
  externalAt,
  canAddPairs,
  enableBlockedMinutes,
  chats,
  onRetryChats,
  onPair,
  onChangePair,
  onEnable,
}: FeishuBridgePairsProps & { chats: ChatsRead; onRetryChats?: () => Promise<void> }) {
  const { formatMessage } = useIntl();
  const channelNames = useMemo(() => new Map(channels.map((channel) => [channel.id, channel.name])), [channels]);
  const chatNames = useMemo(
    () => new Map(chats.kind === "read" ? chats.chats.flatMap((chat) => (chat.name ? [[chat.chatId, chat.name] as const] : [])) : []),
    [chats],
  );
  // Pairs waiting for their first enable that an enable could still turn on: one just found in an external
  // group stays listed with its result, but is not offered again (Kirby #74).
  const foundExternal = useCallback(
    (pair: FeishuBridgeChannelPair) => externalAt.get(pair.bindingId) === pair.bindingEpoch,
    [externalAt],
  );
  const pending = useMemo(
    () => pairs.filter((pair) => isFeishuBridgePairPending(pair) && !foundExternal(pair)),
    [foundExternal, pairs],
  );
  // "#channel ↔ group", as each row and each enable choice names a pair.
  const pairLabel = useCallback((pair: FeishuBridgeChannelPair) => {
    const name = channelNames.get(pair.raftChannelId);
    const channel = name
      ? formatMessage({ id: "settings.feishuBridge.pair.channelName" }, { name })
      : formatMessage({ id: "settings.feishuBridge.pair.raftChannel" });
    const group = chatNames.get(pair.feishuChatId) ?? formatMessage({ id: "settings.feishuBridge.pair.feishuGroupGeneric" });
    return { channel, text: formatMessage({ id: "settings.feishuBridge.pair.row" }, { channel, group }) };
  }, [channelNames, chatNames, formatMessage]);

  return (
    <>
      {managing && !canAddPairs && (
        <Text.Sans variant="muted" className="block" data-testid="feishu-bridge-pairing-waits">
          {helperText(formatMessage({ id: "settings.feishuBridge.pair.waitingVerification" }), { why: "recovery", about: "Feishu pairing" })}
        </Text.Sans>
      )}
      {managing && canAddPairs && onRetryChats && (
        <PairForm
          channels={channels}
          chats={chats}
          pairs={pairs}
          busy={busy}
          onRetryChats={onRetryChats}
          onPair={onPair}
        />
      )}
      {pairs.length > 0 && (
        <ul className="stack-y-2" aria-label={formatMessage({ id: "settings.feishuBridge.pair.listLabel" })} data-testid="feishu-bridge-pairs">
          {pairs.map((pair) => (
            <PairRow
              key={pair.bindingId}
              pair={pair}
              label={pairLabel(pair)}
              note={notes.get(pair.bindingId) ?? (foundExternal(pair) ? "settings.feishuBridge.enable.result.external" : null)}
              managing={managing}
              busy={busy}
              onChangePair={onChangePair}
            />
          ))}
        </ul>
      )}
      {managing && canAddPairs && pending.length > 0 && (
        <EnableStep pending={pending} labelOf={pairLabel} blockedMinutes={enableBlockedMinutes} outboundReady={outboundReady} busy={busy} onEnable={onEnable} />
      )}
    </>
  );
}

/** Step 4: a Raft channel and a group the bot is in; external groups are never listed (design 1.1). */
function PairForm({ channels, chats, pairs, busy, onRetryChats, onPair }: {
  channels: readonly FeishuBridgeRaftChannel[];
  chats: ChatsRead;
  /** The live pairs now: a group is offered unless one of them holds it (not the list's own, older flag). */
  pairs: readonly FeishuBridgeChannelPair[];
  busy: boolean;
  onRetryChats: () => Promise<void>;
  onPair: (input: { raftChannelId: string; feishuChatId: string }) => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  const [raftChannelId, setRaftChannelId] = useState<string | null>(null);
  const [feishuChatId, setFeishuChatId] = useState<string | null>(null);
  const channelOptions = useMemo(() => channels.map((channel) => ({
    value: channel.id,
    label: formatMessage({ id: "settings.feishuBridge.pair.channelName" }, { name: channel.name }),
  })), [channels, formatMessage]);
  const pairedChats = useMemo(() => new Set(pairs.map((pair) => pair.feishuChatId)), [pairs]);
  const chatOptions = useMemo(() => (chats.kind === "read" ? chats.chats : []).filter((chat) => !pairedChats.has(chat.chatId)).map((chat) => ({
    value: chat.chatId,
    label: chat.name ?? formatMessage({ id: "settings.feishuBridge.pair.unnamedGroup" }),
  })), [chats, formatMessage, pairedChats]);
  const selectChannel = useCallback((value: string | number | null) => setRaftChannelId(typeof value === "string" ? value : null), []);
  const selectChat = useCallback((value: string | number | null) => setFeishuChatId(typeof value === "string" ? value : null), []);
  const retry = useCallback(() => { void onRetryChats(); }, [onRetryChats]);
  const pair = useCallback(async () => {
    if (!raftChannelId || !feishuChatId) return;
    if (await onPair({ raftChannelId, feishuChatId })) {
      setRaftChannelId(null);
      setFeishuChatId(null);
    }
  }, [feishuChatId, onPair, raftChannelId]);

  return (
    <div className="@container stack-y-3 border-t border-line-hairline pt-4" data-testid="feishu-bridge-pair-form">
      <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.feishuBridge.pair.title" })}</div>
      <div className="grid gap-x-2 gap-y-1 @lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        <FormField label={formatMessage({ id: "settings.feishuBridge.pair.raftChannel" })} size="compact">
          <ComboboxSelect
            value={raftChannelId}
            onValueChange={selectChannel}
            options={channelOptions}
            aria-label={formatMessage({ id: "settings.feishuBridge.pair.raftChannel" })}
            placeholder={formatMessage({ id: "settings.feishuBridge.pair.channelPlaceholder" })}
            emptyContent={formatMessage({ id: "settings.feishuBridge.pair.noMatch" })}
            disabled={busy}
            showArrow
            autoHighlight
          />
        </FormField>
        <FormField
          label={formatMessage({ id: "settings.feishuBridge.pair.feishuGroup" })}
          size="compact"
          hint={helperText(formatMessage({ id: "settings.feishuBridge.pair.externalHint" }), { why: "consequence", about: "Feishu groups" })}
        >
          <ComboboxSelect
            value={feishuChatId}
            onValueChange={selectChat}
            options={chatOptions}
            aria-label={formatMessage({ id: "settings.feishuBridge.pair.feishuGroup" })}
            placeholder={formatMessage({ id: "settings.feishuBridge.pair.groupPlaceholder" })}
            emptyContent={formatMessage({ id: "settings.feishuBridge.pair.noGroups" })}
            loading={chats.kind === "reading"}
            loadingContent={formatMessage({ id: "settings.feishuBridge.pair.readingGroups" })}
            status={chats.kind === "failed" ? "warning" : undefined}
            disabled={busy}
            showArrow
            autoHighlight
          />
        </FormField>
        <div className="flex items-center gap-2 self-start @lg:mt-6">
          <Button size="md" variant="outline" disabled={busy || !raftChannelId || !feishuChatId} onClick={pair}>
            <Plus size={16} aria-hidden />
            {formatMessage({ id: "settings.feishuBridge.pair.submit" })}
          </Button>
        </div>
      </div>
      {chats.kind === "failed" && (
        <div className="flex flex-wrap items-center gap-2" data-testid="feishu-bridge-groups-failed">
          <Text.Sans size="caption" variant="muted" role="status">
            {helperText(formatMessage({ id: "settings.feishuBridge.pair.groupsFailed" }), { why: "recovery", about: "Feishu groups" })}
          </Text.Sans>
          <Button size="sm" variant="outline" onClick={retry}>{formatMessage({ id: "settings.feishuBridge.pair.retry" })}</Button>
        </div>
      )}
    </div>
  );
}

function PairRow({ pair, label, note, managing, busy, onChangePair }: {
  pair: FeishuBridgeChannelPair;
  label: { channel: string; text: string };
  note: MessageId | null;
  managing: boolean;
  busy: boolean;
  onChangePair: (change: "unpair" | "pause" | "resume", pair: FeishuBridgePairRef) => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  // The epoch the Unpair confirmation was opened at: it is open only while the pair is still at it, and
  // unpairs that pair at that epoch; a change closes it and says so (peng, Kirby #74).
  const [unpairAt, setUnpairAt] = useState<number | null>(null);
  const status = feishuBridgePairStatus(pair);
  // A member can't resume: the bot-removed reason tells them to ask an admin instead (Kirby #74).
  const reasonId = feishuBridgePairReasonId(pair, managing);
  const ref = useMemo(() => ({ bindingId: pair.bindingId, bindingEpoch: pair.bindingEpoch }), [pair.bindingEpoch, pair.bindingId]);
  const confirmingUnpair = unpairAt !== null && unpairAt === pair.bindingEpoch;
  const unpairChanged = unpairAt !== null && unpairAt !== pair.bindingEpoch;
  const pause = useCallback(() => { void onChangePair("pause", ref); }, [onChangePair, ref]);
  const resume = useCallback(() => { void onChangePair("resume", ref); }, [onChangePair, ref]);
  const askUnpair = useCallback(() => setUnpairAt(pair.bindingEpoch), [pair.bindingEpoch]);
  const unpairOpenChange = useCallback((open: boolean) => { if (!open) setUnpairAt(null); }, []);
  const unpair = useCallback(() => {
    const at = unpairAt;
    setUnpairAt(null);
    if (at !== null) void onChangePair("unpair", { bindingId: pair.bindingId, bindingEpoch: at });
  }, [onChangePair, pair.bindingId, unpairAt]);
  const channel = label.channel;

  return (
    <li className="flex min-h-11 items-start justify-between gap-3 rounded-control bg-fill-muted px-3 py-2" data-testid={`feishu-bridge-pair-${pair.bindingId}`}>
      {/* Text on the left (its reason wraps under it); actions at the row's end, level with the title, on every row. */}
      <div className="min-w-0 flex-1 stack-y-1">
        <div className="break-words text-callout font-semibold text-foreground">
          {label.text}
        </div>
        <Badge appearance="soft" variant={STATUS_BADGE[status]}>{formatMessage({ id: FEISHU_BRIDGE_PAIR_STATUS_LABEL_ID[status] })}</Badge>
        {reasonId && <div className="text-footnote text-foreground">{formatMessage({ id: reasonId })}</div>}
        {note && (
          <Text.Sans size="caption" variant="warning" className="block" data-testid="feishu-bridge-pair-result">
            {formatMessage({ id: note })}
          </Text.Sans>
        )}
        {unpairChanged && (
          <Text.Sans size="caption" variant="warning" className="block" data-testid="feishu-bridge-unpair-changed">
            {formatMessage({ id: "settings.feishuBridge.pair.unpairChanged" })}
          </Text.Sans>
        )}
      </div>
      {managing && (
        <div className="flex shrink-0 items-center gap-1">
          {status === "syncing" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={pause}>{formatMessage({ id: "settings.feishuBridge.pair.pause" })}</Button>
          )}
          {feishuBridgePairResumable(pair) && (
            <Button size="sm" variant="outline" disabled={busy} onClick={resume}>{formatMessage({ id: "settings.feishuBridge.pair.resume" })}</Button>
          )}
          {/* Unpairing deletes nothing (the channel, the group and synced messages stay): a word, not a trash can. */}
          <Button size="sm" variant="ghost" disabled={busy} onClick={askUnpair}>
            {formatMessage({ id: "settings.feishuBridge.pair.unpairConfirm" })}
          </Button>
          <AlertDialog open={confirmingUnpair} onOpenChange={unpairOpenChange}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{formatMessage({ id: "settings.feishuBridge.pair.unpairTitle" }, { channel })}</AlertDialogTitle>
                <AlertDialogClose />
              </AlertDialogHeader>
              <AlertDialogBody>
                <AlertDialogDescription>
                  {helperText(formatMessage({ id: "settings.feishuBridge.pair.unpairDescription" }), { why: "consequence", about: "Feishu pair" })}
                </AlertDialogDescription>
              </AlertDialogBody>
              <AlertDialogFooter>
                <AlertDialogCancel size="md">{formatMessage({ id: "settings.common.cancel" })}</AlertDialogCancel>
                <AlertDialogAction variant="danger" size="md" onClick={unpair}>{formatMessage({ id: "settings.feishuBridge.pair.unpairConfirm" })}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
    </li>
  );
}

/**
 * Step 5: the pairs waiting for their first enable, chosen one by one, enabled through a confirmation
 * that says held messages come too and takes the person's statement that Feishu approved
 * im:message.group_msg (Kirby #74). Waits for Raft to be able to send to Feishu.
 */
function EnableStep({ pending, labelOf, blockedMinutes, outboundReady, busy, onEnable }: {
  pending: readonly FeishuBridgeChannelPair[];
  blockedMinutes: number | null;
  labelOf: (pair: FeishuBridgeChannelPair) => { text: string };
  outboundReady: boolean;
  busy: boolean;
  onEnable: (pairs: FeishuBridgePairRef[]) => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  // Unchecked pairs (all are chosen at first).
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  // The pairs the open confirmation is for, as the person saw them.
  const [confirming, setConfirming] = useState<FeishuBridgePairRef[] | null>(null);
  const [approved, setApproved] = useState(false);
  // At most the server's limit per request; the rest stay chosen for the next one.
  const chosen = pending.filter((pair) => !skipped.has(pair.bindingId)).slice(0, FEISHU_BRIDGE_PAIR_CHECK_LIMIT);
  const toggle = useCallback((bindingId: string, checked: boolean) => {
    setSkipped((current) => {
      const next = new Set(current);
      if (checked) next.delete(bindingId);
      else next.add(bindingId);
      return next;
    });
  }, []);
  const open = useCallback(() => {
    setApproved(false);
    setConfirming(chosen.map((pair) => ({ bindingId: pair.bindingId, bindingEpoch: pair.bindingEpoch })));
  }, [chosen]);
  const openChange = useCallback((next: boolean) => { if (!next) setConfirming(null); }, []);
  const approve = useCallback((checked: boolean) => setApproved(checked), []);
  const enable = useCallback(() => {
    const target = confirming;
    setConfirming(null);
    if (target) void onEnable(target);
  }, [confirming, onEnable]);
  const count = confirming?.length ?? chosen.length;

  return (
    <div className="stack-y-3 border-t border-line-hairline pt-4" data-testid="feishu-bridge-enable">
      <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.feishuBridge.enable.title" })}</div>
      <ul className="stack-y-2" aria-label={formatMessage({ id: "settings.feishuBridge.enable.choose" })}>
        {pending.map((pair) => (
          <EnableChoice key={pair.bindingId} pair={pair} label={labelOf(pair).text} checked={!skipped.has(pair.bindingId)} disabled={busy} onToggle={toggle} />
        ))}
      </ul>
      <div className="stack-y-1">
        <div>
          <Button size="md" variant="accent" disabled={busy || !outboundReady || blockedMinutes !== null || chosen.length === 0} onClick={open}>
            {formatMessage({ id: "settings.feishuBridge.enable.submit" }, { count: chosen.length })}
          </Button>
        </div>
        {outboundReady && blockedMinutes !== null && (
          <Text.Sans size="caption" variant="muted" className="block" data-testid="feishu-bridge-enable-blocked">
            {helperText(formatMessage({ id: "settings.feishuBridge.error.rateLimitedFor" }, { minutes: blockedMinutes }), { why: "recovery", about: "Feishu sync" })}
          </Text.Sans>
        )}
        {!outboundReady && (
          <Text.Sans size="caption" variant="muted" className="block" data-testid="feishu-bridge-outbound-unavailable">
            {helperText(formatMessage({ id: "settings.feishuBridge.enable.outboundUnavailable" }), { why: "consequence", about: "Feishu sync" })}
          </Text.Sans>
        )}
      </div>
      <AlertDialog open={confirming !== null} onOpenChange={openChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{formatMessage({ id: "settings.feishuBridge.enable.dialogTitle" }, { count })}</AlertDialogTitle>
            <AlertDialogClose />
          </AlertDialogHeader>
          <AlertDialogBody>
            <AlertDialogDescription>
              {helperText(formatMessage({ id: "settings.feishuBridge.enable.dialogDescription" }), { why: "consequence", about: "Feishu sync" })}
            </AlertDialogDescription>
            <label className="mt-3 flex items-start gap-2 text-callout font-semibold text-foreground">
              <Checkbox checked={approved} onCheckedChange={approve} className="shrink-0" data-testid="feishu-bridge-enable-approved" />
              <span className="min-w-0">{formatMessage({ id: "settings.feishuBridge.enable.approved" })}</span>
            </label>
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel size="md">{formatMessage({ id: "settings.common.cancel" })}</AlertDialogCancel>
            <AlertDialogAction variant="accent" size="md" disabled={!approved} onClick={enable}>
              {formatMessage({ id: "settings.feishuBridge.enable.confirm" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function EnableChoice({ pair, label, checked, disabled, onToggle }: {
  pair: FeishuBridgeChannelPair;
  label: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (bindingId: string, checked: boolean) => void;
}) {
  const change = useCallback((next: boolean) => onToggle(pair.bindingId, next), [onToggle, pair.bindingId]);
  return (
    <li>
      <label className="flex items-start gap-2 text-callout text-foreground">
        <Checkbox checked={checked} disabled={disabled} onCheckedChange={change} className="shrink-0" />
        <span className="min-w-0 break-words">{label}</span>
      </label>
    </li>
  );
}
