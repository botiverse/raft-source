import { useCallback, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  helperText,
} from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ImBridgeProviderEntry, ImBridgeProviderId } from "@botiverse/raft-shared";
import Banner from "../../../components/ui/Banner";
import { IM_BRIDGE_PROVIDER_DEFINITIONS } from "./imBridgeProviderDefinitions";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";

/**
 * Connect an IM (v3 §1.5): one row per provider that is on for this server, with how it connects and about how long
 * it takes. A provider already connected can't be chosen again (one connection per provider, §8-1) and says which
 * account. The primary button names where it goes: Slack leaves for Slack's authorization, Feishu continues to its
 * setup steps on its connection page. `onContinue` resolves when it is done or has failed (it says so itself).
 */
function isOpen(entry: ImBridgeProviderEntry): boolean {
  return entry.connection === null && entry.error === null;
}

export function ImBridgeProviderChooser({
  providers,
  onContinue,
  onClose,
}: {
  providers: readonly ImBridgeProviderEntry[];
  onContinue: (provider: ImBridgeProviderId) => Promise<boolean>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const choices = useMemo(() => IM_BRIDGE_PROVIDER_DEFINITIONS.flatMap((definition) => {
    const entry = providers.find((provider) => provider.id === definition.id);
    return entry?.enabled && entry.canManage ? [{ definition, entry }] : [];
  }), [providers]);
  // Open to connect: not connected, and its state could be read (one that can't be read is never offered; peng 18656 #4).
  const firstOpen = choices.find((choice) => isOpen(choice.entry))?.definition.id ?? null;
  const [chosen, setChosen] = useState<ImBridgeProviderId | null>(firstOpen);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const items = useMemo(() => choices.map(({ definition, entry }) => {
    const name = formatMessage({ id: definition.nameId });
    const connected = entry.connection !== null;
    const unreadable = !connected && entry.error !== null;
    return {
      value: definition.id,
      label: name,
      searchText: name,
      media: <ImBridgeProviderIcon provider={definition.id} size="md" />,
      // How it connects and how long it takes, as facts that wrap rather than cut (Kirby: "about 1…" was cut).
      meta: connected
        ? formatMessage({ id: "settings.imBridges.choose.connected" }, { name: entry.connection?.accountName ?? name })
        : unreadable
          ? formatMessage({ id: "settings.imBridges.choose.unavailable" })
          : { groups: [[formatMessage({ id: definition.howToConnectId }), formatMessage({ id: definition.durationId })]] },
      disabled: !isOpen(entry),
    };
  }), [choices, formatMessage]);
  const chosenDefinition = IM_BRIDGE_PROVIDER_DEFINITIONS.find((definition) => definition.id === chosen) ?? null;
  const choose = useCallback((value: string) => setChosen(value as ImBridgeProviderId), []);
  // Focus starts on the chosen provider (the first that can be chosen), not on ×.
  const list = useRef<HTMLDivElement>(null);
  const initialFocus = useCallback(
    () => list.current?.querySelector<HTMLElement>("[role='radio'][aria-checked='true'], [role='radio']:not([aria-disabled='true'])") ?? true,
    [],
  );
  const openChange = useCallback((open: boolean) => { if (!open && !busy) onClose(); }, [busy, onClose]);
  const proceed = useCallback(async () => {
    if (!chosen) return;
    setBusy(true);
    setFailed(false);
    const done = await onContinue(chosen);
    setBusy(false);
    if (!done) setFailed(true);
  }, [chosen, onContinue]);

  return (
    <Dialog open onOpenChange={openChange}>
      <DialogContent size="md" initialFocus={initialFocus} data-testid="im-bridge-provider-chooser">
        <DialogHeader>
          <DialogTitle>{formatMessage({ id: "settings.imBridges.choose.title" })}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody className="stack-y-3" ref={list}>
          <ChoiceList
            items={items}
            value={chosen}
            onValueChange={choose}
            aria-label={formatMessage({ id: "settings.imBridges.choose.title" })}
            searchLabel={formatMessage({ id: "settings.imBridges.choose.search" })}
            clearSearchLabel={formatMessage({ id: "settings.imBridges.picker.clearSearch" })}
            noMatchLabel={formatMessage({ id: "settings.imBridges.picker.noMatch" })}
          />
          {failed && (
            <Banner intent="warning" density="sm" withIcon data-testid="im-bridge-provider-chooser-failed">
              {helperText(formatMessage({ id: "settings.imBridges.choose.failed" }), { why: "recovery", about: "connecting an IM" })}
            </Banner>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="md" disabled={busy} onClick={onClose}>
            {formatMessage({ id: "settings.common.cancel" })}
          </Button>
          <Button
            variant="accent"
            size="md"
            disabled={!chosenDefinition}
            loading={busy}
            loadingLabel={formatMessage({ id: "settings.imBridges.choose.continuing" })}
            onClick={proceed}
            data-testid="im-bridge-provider-chooser-continue"
          >
            {formatMessage({ id: chosenDefinition?.continueId ?? "settings.imBridges.choose.continue" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
