import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
  Spinner,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ImBridgeChannelProvider, ImBridgeConversationsResponse, ImBridgeProviderId } from "@botiverse/raft-shared";
import Banner from "../../../components/ui/Banner";
import FormField from "../../../components/ui/FormField";
import { imBridgeConversationLabel, imBridgeUnavailableConversationId } from "./imBridgeCopy";
import { imBridgeProviderDefinition } from "./imBridgeProviderDefinitions";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";
import { isImBridgeConnectionRefusal } from "./imBridgesApi";
import type { ImBridgesClient } from "./imBridgesApi";

// The two choices of the channel's IM bridge dialog (v3 4.2, 4.3): which IM (a Select, only when more than one can
// be offered) and which of its channels or groups (a ChoiceList with search). A provider whose connection must be
// fixed first, or whose list couldn't be read, says so in the list's place with the one button that helps; the IM
// chosen is kept.

export function ImBridgeConversationPicker({
  client,
  channelId,
  providers,
  provider,
  onProviderChange,
  conversationId,
  onConversationChange,
  needsAttention,
  onOpenConnection,
  onReadChannelAgain,
  listVersion = 0,
  disabled,
}: {
  client: ImBridgesClient;
  channelId: string;
  /** The providers this channel can be offered: usable, or connected but needing attention or unreadable. */
  providers: readonly ImBridgeChannelProvider[];
  provider: ImBridgeChannelProvider | null;
  onProviderChange: (provider: ImBridgeProviderId) => void;
  conversationId: string | null;
  /** The chosen conversation, and its name as shown (for the dialog's sentences). */
  onConversationChange: (conversationId: string, label: string) => void;
  /** A save was refused because the connection must be fixed first (409): drawn like `needs_attention`. */
  needsAttention: boolean;
  onOpenConnection: (provider: ImBridgeProviderId) => void;
  /** Reads the channel's IM bridge again: Try again for an IM whose state couldn't be read (peng 18663 #4). */
  onReadChannelAgain: () => void;
  /** A new value reads the conversation list again (a refusal about one of them, Kirby #87). */
  listVersion?: number;
  disabled?: boolean;
}) {
  const { formatMessage } = useIntl();
  const providerItems = useMemo(() => providers.map((entry) => {
    const name = formatMessage({ id: imBridgeProviderDefinition(entry.id).nameId });
    const label = entry.accountName ? formatMessage({ id: "settings.imBridges.dialog.providerAccount" }, { provider: name, account: entry.accountName }) : name;
    return {
      value: entry.id,
      label: entry.unusableReason === "needs_attention"
        ? formatMessage({ id: "settings.imBridges.dialog.providerNeedsAttention" }, { provider: label })
        : label,
    };
  }), [formatMessage, providers]);
  const changeProvider = useCallback((value: ImBridgeProviderId | null) => { if (value) onProviderChange(value); }, [onProviderChange]);

  return (
    <div className="stack-y-4">
      {providers.length > 1 && (
        <FormField label={formatMessage({ id: "settings.imBridges.dialog.im" })}>
          <Select<ImBridgeProviderId> chrome="field" value={provider?.id ?? null} onValueChange={changeProvider} items={providerItems} disabled={disabled}>
            <SelectTrigger data-testid="im-bridge-dialog-provider">
              <SelectValue />
              <SelectIcon />
            </SelectTrigger>
            <SelectContent>
              <SelectList>
                {providerItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    <ImBridgeProviderIcon provider={item.value} size="xs" />
                    <SelectItemText>{item.label}</SelectItemText>
                    <SelectItemIndicator />
                  </SelectItem>
                ))}
              </SelectList>
            </SelectContent>
          </Select>
        </FormField>
      )}
      {provider && (
        <ProviderConversations
          // A new list for each IM (one IM's answer never shows under another), and for each listVersion.
          key={`${provider.id}:${listVersion}`}
          client={client}
          channelId={channelId}
          provider={provider}
          conversationId={conversationId}
          onConversationChange={onConversationChange}
          needsAttention={needsAttention || provider.unusableReason === "needs_attention"}
          onOpenConnection={onOpenConnection}
          onReadChannelAgain={onReadChannelAgain}
          disabled={disabled}
        />
      )}
    </div>
  );
}

type ConversationsState =
  | { kind: "loading" }
  | { kind: "ready"; conversations: ImBridgeConversationsResponse["conversations"] }
  /** The list was refused because the connection must be fixed first: Open connection, never a list retry. */
  | { kind: "needsAttention" }
  | { kind: "failed" };

function ProviderConversations({
  client,
  channelId,
  provider,
  conversationId,
  onConversationChange,
  needsAttention,
  onOpenConnection,
  onReadChannelAgain,
  disabled,
}: {
  client: ImBridgesClient;
  channelId: string;
  provider: ImBridgeChannelProvider;
  conversationId: string | null;
  onConversationChange: (conversationId: string, label: string) => void;
  needsAttention: boolean;
  onOpenConnection: (provider: ImBridgeProviderId) => void;
  onReadChannelAgain: () => void;
  disabled?: boolean;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const definition = imBridgeProviderDefinition(provider.id);
  const providerName = formatMessage({ id: definition.nameId });
  const noun = formatMessage({ id: definition.conversationNounId });
  const [state, setState] = useState<ConversationsState>({ kind: "loading" });
  const started = useRef(0);
  const canRead = provider.usable && !needsAttention;

  const read = useCallback(async () => {
    if (!canRead) return;
    started.current += 1;
    const mine = started.current;
    setState({ kind: "loading" });
    try {
      const answer = await client.conversations(channelId, provider.id);
      if (started.current === mine) setState({ kind: "ready", conversations: answer.conversations });
    } catch (cause) {
      if (started.current === mine) setState({ kind: isImBridgeConnectionRefusal(cause) ? "needsAttention" : "failed" });
    }
  }, [canRead, channelId, client, provider.id]);
  useEffect(() => { void read(); }, [read]);
  const openConnection = useCallback(() => onOpenConnection(provider.id), [onOpenConnection, provider.id]);

  const items = useMemo(() => (state.kind === "ready" ? state.conversations : []).map((conversation) => {
    const label = imBridgeConversationLabel(provider.id, conversation.name, conversation.id);
    const unavailableId = conversation.available ? null : imBridgeUnavailableConversationId(provider.id, conversation.unavailableReason);
    return {
      value: conversation.id,
      label,
      searchText: label,
      meta: unavailableId ? formatMessage({ id: unavailableId }) : undefined,
      disabled: !conversation.available,
    };
  }), [formatMessage, provider.id, state]);
  const choose = useCallback((value: string) => {
    onConversationChange(value, items.find((item) => item.value === value)?.label ?? value);
  }, [items, onConversationChange]);

  // v3 4.3: never an empty list for a connection that must be fixed, or a list that couldn't be read.
  if (needsAttention || state.kind === "needsAttention" || (!provider.usable && provider.unusableReason === "needs_attention")) {
    return (
      <Banner
        intent="warning"
        withIcon
        data-testid="im-bridge-dialog-needs-attention"
        actions={<Button variant="default" size="md" onClick={openConnection}>{formatMessage({ id: "settings.imBridges.action.openConnection" }, { provider: providerName })}</Button>}
      >
        {helperText(formatMessage({ id: "settings.imBridges.dialog.fixConnection" }, { provider: providerName, noun }), { why: "recovery", about: "IM bridge" })}
      </Banner>
    );
  }
  if (!provider.usable || state.kind === "failed") {
    return (
      <Banner
        intent="warning"
        withIcon
        data-testid="im-bridge-dialog-unavailable"
        // An IM whose state couldn't be read reads the channel again; a list that couldn't be read reads the list.
        actions={<Button variant="default" size="md" onClick={provider.usable ? read : onReadChannelAgain}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
      >
        {helperText(formatMessage({ id: "settings.imBridges.dialog.listFailed" }, { provider: providerName, noun }), { why: "recovery", about: "IM bridge" })}
      </Banner>
    );
  }
  if (state.kind === "loading") {
    return (
      <div aria-busy="true" className="flex min-h-40 items-center justify-center" data-testid="im-bridge-dialog-conversations-loading">
        <Spinner size="md" aria-label={formatMessage({ id: "common.loading" })} />
      </div>
    );
  }
  return (
    <div className="stack-y-2">
      <ChoiceList
        items={items}
        value={conversationId}
        onValueChange={choose}
        disabled={disabled}
        search="always"
        aria-label={formatMessage({ id: definition.conversationFieldId })}
        searchLabel={formatMessage({ id: definition.searchConversationsId })}
        searchPlaceholder={formatMessage({ id: definition.searchConversationsId })}
        clearSearchLabel={formatMessage({ id: "settings.imBridges.picker.clearSearch" })}
        noMatchLabel={formatMessage({ id: "settings.imBridges.picker.noMatch" })}
        empty={formatMessage({ id: "settings.imBridges.dialog.noConversations" }, { provider: providerName, noun })}
        data-testid="im-bridge-dialog-conversations"
      />
      {provider.id === "feishu" && (
        <div className="stack-y-2" data-testid="im-bridge-dialog-feishu-notes">
          <Text.Sans variant="muted" size="small" className="block">
            {helperText(formatMessage({ id: "settings.imBridges.dialog.feishuBotGroupsOnly" }), { why: "recovery", about: "IM bridge" })}
          </Text.Sans>
          <Text.Sans variant="muted" size="small" className="block">
            {helperText(formatMessage({ id: "settings.imBridges.dialog.feishuGroupMsgConsequence" }), { why: "consequence", about: "IM bridge" })}
          </Text.Sans>
        </div>
      )}
    </div>
  );
}
