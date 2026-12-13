import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemLeading,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
  Text,
  Textarea,
  helperText,
} from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import Banner from "../../components/ui/Banner";
import AvatarSlot from "../../components/ui/AvatarSlot";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import { useMessageStore } from "../../store/messageStore";
import { BUILD_CAPABILITIES, BUILD_CHANNEL_MAX_ATTEMPTS, DEFAULT_BUILD_CAPABILITIES, buildAgents, buildChannelName, buildRequestText } from "./buildYourOwn";
import type { BuildCapability } from "./buildYourOwn";

/** The server's channel description limit (`POST /channels`). */
const CHANNEL_DESCRIPTION_MAX = 500;

/** What went wrong, in the words the dialog says it. */
type BuildError =
  | { kind: "nameTaken"; name: string }
  | { kind: "agentCantJoin"; agent: string }
  | { kind: "forbidden" }
  | { kind: "notPosted"; channel: string }
  | { kind: "other"; message: string | null };

interface ApiError {
  response?: { status?: number; data?: { code?: string; error?: string } };
}

function agentName(agent: Pick<Agent, "displayName" | "name">): string {
  return agent.displayName || agent.name;
}

function channelDescription(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= CHANNEL_DESCRIPTION_MAX ? trimmed : `${trimmed.slice(0, CHANNEL_DESCRIPTION_MAX - 1)}…`;
}

/**
 * "Build your own app" (v7 prototype part 5 E1 `build`, #wg-apps-ux:#54), from the Apps page's Add menu: say what
 * the App should do, pick the agent that builds it and what it can do to start with. Start makes a private channel
 * `#build-<what>` with the person and the agent (this server only), posts the request there @mentioning the agent so
 * it wakes, and opens the channel: the build, its questions and the one approval (the agent's `raft integration app
 * prepare` card) all happen there; there is no separate "building" state. No developer form: someone who already
 * has a service says so in the text (cindyz, AppFather).
 *
 * A taken name moves to `-2` … `-9`. A channel made whose request then failed to post stays: Start posts it again
 * there instead of making another.
 */
export function BuildYourOwnDialog({ onClose }: { onClose: () => void }) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const allAgents = useAgentStore((state) => state.agents);
  const createChannel = useChannelStore((state) => state.createChannel);
  const sendMessage = useMessageStore((state) => state.sendMessage);
  const formId = useId();
  const agentLabelId = useId();
  const capabilitiesLabelId = useId();
  const textRef = useRef<HTMLTextAreaElement>(null);

  const agents = useMemo(() => buildAgents(allAgents), [allAgents]);
  const [description, setDescription] = useState("");
  const [agentId, setAgentId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<readonly BuildCapability[]>(DEFAULT_BUILD_CAPABILITIES);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<BuildError | null>(null);
  // A channel made on an earlier Start whose request didn't post: Start posts it there.
  const [made, setMade] = useState<{ id: string; name: string; agentId: string } | null>(null);

  const agent = agents.find((candidate) => candidate.id === agentId) ?? null;
  const name = agent ? agentName(agent) : null;
  const ready = description.trim() !== "" && agent !== null && !busy;

  const handleDescription = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    setDescription(event.target.value);
    if (error?.kind !== "notPosted") setError(null);
  }, [error]);
  const handleAgent = useCallback((value: string | null) => {
    setAgentId(value);
    if (error?.kind !== "notPosted") setError(null);
  }, [error]);
  const handleCapabilities = useCallback((values: string[]) => {
    setCapabilities(BUILD_CAPABILITIES.filter((c) => values.includes(c.key)).map((c) => c.key));
  }, []);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !busy) onClose();
  }, [busy, onClose]);

  const handleSubmit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!agent || !description.trim() || busy) return;
    setBusy(true);
    setError(null);
    // The channel: the one an earlier Start made for this agent, else a new one, the next `-N` while a name is taken.
    let channel = made && made.agentId === agent.id ? { id: made.id, name: made.name } : null;
    if (!channel) {
      for (let attempt = 1; attempt <= BUILD_CHANNEL_MAX_ATTEMPTS && !channel; attempt += 1) {
        const channelName = buildChannelName(description, attempt);
        try {
          const created = await createChannel(channelName, channelDescription(description), { visibility: "private", agentIds: [agent.id] });
          channel = { id: created.id, name: created.name };
        } catch (err) {
          const response = (err as ApiError).response;
          if (response?.status === 409 && attempt < BUILD_CHANNEL_MAX_ATTEMPTS) continue;
          const code = response?.data?.code;
          setError(
            response?.status === 409 ? { kind: "nameTaken", name: buildChannelName(description) }
              : code === "agent_not_in_server" ? { kind: "agentCantJoin", agent: agentName(agent) }
                : code === "channel_create_forbidden" ? { kind: "forbidden" }
                  : { kind: "other", message: response?.data?.error ?? null },
          );
          setBusy(false);
          return;
        }
      }
    }
    if (!channel) return;
    try {
      await sendMessage(
        channel.id,
        buildRequestText(agent.name, description, capabilities),
        undefined, undefined, undefined, undefined,
        [{ type: "agent", id: agent.id, name: agent.name }],
      );
    } catch {
      setMade({ ...channel, agentId: agent.id });
      setError({ kind: "notPosted", channel: channel.name });
      setBusy(false);
      return;
    }
    onClose();
    nav.toChannel(channel.id);
  }, [agent, busy, capabilities, createChannel, description, made, nav, onClose, sendMessage]);

  const title = formatMessage({ id: "apps.build.title" });
  const closeLabel = formatMessage({ id: "common.close" });
  const agentItems = useMemo(() => agents.map((candidate) => ({ value: candidate.id, label: agentName(candidate) })), [agents]);
  const capabilityItems = useMemo(() => BUILD_CAPABILITIES.map((c) => ({
    value: c.key,
    label: formatMessage({ id: c.labelId }),
    meta: formatMessage({ id: c.hintId }),
  })), [formatMessage]);
  const errorText = error === null ? null
    : error.kind === "nameTaken" ? formatMessage({ id: "apps.build.error.nameTaken" }, { name: error.name })
      : error.kind === "agentCantJoin" ? formatMessage({ id: "apps.build.error.agentCantJoin" }, { name: error.agent })
        : error.kind === "forbidden" ? formatMessage({ id: "apps.build.error.forbidden" })
          : error.kind === "notPosted" ? formatMessage({ id: "apps.build.error.notPosted" }, { name: error.channel })
            : error.message ?? formatMessage({ id: "apps.build.error.other" });

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        className="max-w-lg"
        initialFocus={textRef}
        data-testid="apps-build-dialog"
        title={title}
        closeLabel={closeLabel}
        closeDisabled={busy}
        header={(
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogClose aria-label={closeLabel} disabled={busy} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-5 font-normal">
          <form id={formId} onSubmit={handleSubmit} noValidate className="grid gap-5">
            <Field>
              <FieldLabel>{formatMessage({ id: "apps.build.whatLabel" })}</FieldLabel>
              <Textarea
                ref={textRef}
                className="w-full resize-y"
                rows={3}
                value={description}
                onChange={handleDescription}
                readOnly={busy}
                aria-required="true"
                placeholder={formatMessage({ id: "apps.build.whatPlaceholder" })}
                data-testid="apps-build-description"
              />
            </Field>
            <Field>
              <FieldLabel id={agentLabelId} nativeLabel={false} render={<div />}>{formatMessage({ id: "apps.build.whoLabel" })}</FieldLabel>
              {agents.length === 0 ? (
                <Text.Sans size="small" variant="muted" render={<p />} className="m-0" data-testid="apps-build-no-agents">
                  {helperText(formatMessage({ id: "apps.build.noAgents" }), { why: "recovery", about: "no agents" })}
                </Text.Sans>
              ) : (
                <Select<string> chrome="field" items={agentItems} value={agentId} onValueChange={handleAgent} disabled={busy}>
                  <SelectTrigger className="w-full" aria-labelledby={agentLabelId} aria-required="true" data-testid="apps-build-agent">
                    <SelectValue placeholder={formatMessage({ id: "apps.build.whoPlaceholder" })}>
                      {(value: unknown) => {
                        const picked = agents.find((candidate) => candidate.id === value);
                        return picked ? (
                          <span className="flex min-w-0 items-center gap-2">
                            <AvatarSlot context="menu-item" type="agent" agentAvatarUrl={picked.avatarUrl} />
                            <span className="truncate">{agentName(picked)}</span>
                          </span>
                        ) : formatMessage({ id: "apps.build.whoPlaceholder" });
                      }}
                    </SelectValue>
                    <SelectIcon />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectList>
                      {agents.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id} data-testid={`apps-build-agent-${candidate.id}`}>
                          <SelectItemLeading>
                            <AvatarSlot context="menu-item" type="agent" agentAvatarUrl={candidate.avatarUrl} />
                          </SelectItemLeading>
                          <SelectItemText>{agentName(candidate)}</SelectItemText>
                          <SelectItemIndicator />
                        </SelectItem>
                      ))}
                    </SelectList>
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field>
              <FieldLabel id={capabilitiesLabelId} nativeLabel={false} render={<div />}>{formatMessage({ id: "apps.build.canDoLabel" })}</FieldLabel>
              <ChoiceList
                multiple
                aria-labelledby={capabilitiesLabelId}
                items={capabilityItems}
                value={capabilities}
                onValueChange={handleCapabilities}
                disabled={busy}
                searchLabel={formatMessage({ id: "apps.build.canDoLabel" })}
                clearSearchLabel={formatMessage({ id: "search.clearSearch" })}
              />
              <FieldDescription>
                {helperText(
                  name
                    ? formatMessage({ id: "apps.build.canDoNote" }, { name })
                    : formatMessage({ id: "apps.build.canDoNoteNoAgent" }),
                  { why: "consequence", about: "capabilities" },
                )}
              </FieldDescription>
            </Field>
          </form>
          {errorText ? (
            <Banner intent="destructive" density="sm" data-testid="apps-build-error" data-error={error?.kind}>
              {errorText}
            </Banner>
          ) : null}
          <Text.Sans size="caption" variant="muted" render={<p />} className="m-0" data-testid="apps-build-scope">
            {helperText(formatMessage({ id: "apps.build.scope" }), { why: "audience", about: "who can use it" })}
          </Text.Sans>
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <DialogClose render={<Button size="lg" variant="ghost" />} disabled={busy}>{formatMessage({ id: "common.confirm.cancel" })}</DialogClose>
          <DialogCommit>
            {(inHead) => (
              <Button type="submit" form={formId} size={inHead ? "md" : "lg"} variant="primary" loading={busy} disabled={!ready} data-testid="apps-build-start">
                {name ? formatMessage({ id: "apps.build.startWith" }, { name }) : formatMessage({ id: "apps.build.start" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
