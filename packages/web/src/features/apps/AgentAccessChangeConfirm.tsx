import { ScrollArea, Text, helperText } from "@botiverse/raft-ui";
import { useId } from "react";
import { useIntl } from "react-intl";
import ConfirmDialog from "../../components/ConfirmDialog";
import AvatarSlot from "../../components/ui/AvatarSlot";
import type { MessageId } from "../../i18n/messages";

/** An agent a range change names. */
export type AgentAccessChangeAgent = { id: string; name: string; avatarUrl: string | null };

/** `off`: All → Selected agents (who turns off, who stays on). `on`: Selected → All agents, or the server vouch on (who turns on, who stays off). */
export type AgentAccessChangeDirection = "off" | "on";

const COPY: Record<AgentAccessChangeDirection, {
  title: MessageId; titleNone: MessageId; body: MessageId; confirm: MessageId;
  first: MessageId; firstHint: MessageId; second: MessageId; secondHint: MessageId;
}> = {
  off: {
    title: "apps.detail.access.confirm.offTitle",
    titleNone: "apps.detail.access.confirm.offTitleNone",
    body: "apps.detail.access.confirm.offBody",
    confirm: "apps.detail.access.confirm.offConfirm",
    first: "apps.detail.access.confirm.turnsOff",
    firstHint: "apps.detail.access.confirm.turnsOffHint",
    second: "apps.detail.access.confirm.staysOn",
    secondHint: "apps.detail.access.confirm.staysOnHint",
  },
  on: {
    title: "apps.detail.access.confirm.onTitle",
    titleNone: "apps.detail.access.confirm.onTitleNone",
    body: "apps.detail.access.confirm.onBody",
    confirm: "apps.detail.access.confirm.onConfirm",
    first: "apps.detail.access.confirm.turnsOn",
    firstHint: "apps.detail.access.confirm.turnsOnHint",
    second: "apps.detail.access.confirm.staysOff",
    secondHint: "apps.detail.access.confirm.staysOffHint",
  },
};

function AgentList({ title, hint, agents, testId }: { title: string; hint: string; agents: readonly AgentAccessChangeAgent[]; testId: string }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="stack-y-2" data-testid={testId}>
      <div className="stack-y-0.5">
        <h3 id={titleId} className="text-subhead font-semibold text-foreground">{title}</h3>
        <Text.Sans size="small" variant="muted">{helperText(hint, { why: "consequence", about: "app agent access" })}</Text.Sans>
      </div>
      {/* Each list scrolls on its own: the dialog keeps a confirmation's size however many agents there are. */}
      <ScrollArea trigger="none" className="max-h-44 rounded-container border border-line-hairline bg-layer-card" contentClassName="py-1">
        <ul aria-labelledby={titleId}>
          {agents.map((agent) => (
            <li key={agent.id} className="flex min-w-0 items-center gap-3 px-3 py-1.5" data-testid="agent-access-change-agent">
              <AvatarSlot context="compact-row" type="agent" agentAvatarUrl={agent.avatarUrl} />
              <span className="min-w-0 truncate text-subhead text-foreground">{agent.name}</span>
            </li>
          ))}
        </ul>
      </ScrollArea>
    </section>
  );
}

/**
 * Confirming a change of which agents an installed App reaches (#proj-apps:#102, design 5), in
 * both directions, with every agent it names and how many: towards Selected agents the ones that
 * turn off and the ones that stay on (orange: it interrupts, and switching back undoes it);
 * towards All agents (or the server vouch on) the ones that turn on and the ones a person turned
 * off, which stay off (pink: it does a thing). Focus starts on Cancel. An empty list is left out.
 * `onConfirm` makes the change; a throw keeps the dialog open with its message (the lists changed
 * since: the caller gives the fresh ones).
 */
export function AgentAccessChangeConfirm({
  direction,
  appName,
  changing,
  staying,
  body,
  onConfirm,
  onClose,
}: {
  direction: AgentAccessChangeDirection;
  /** In place of the direction's sentence: the server vouch's, which also says what it means beyond the agents. */
  body?: MessageId;
  appName: string;
  /** Turns off (`off`) or turns on (`on`). */
  changing: readonly AgentAccessChangeAgent[];
  /** Stays on (`off`) or stays off (`on`). */
  staying: readonly AgentAccessChangeAgent[];
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const copy = COPY[direction];
  const count = changing.length;
  const title = count > 0
    ? formatMessage({ id: copy.title }, { app: appName, count })
    : formatMessage({ id: copy.titleNone }, { app: appName });
  return (
    <ConfirmDialog
      title={title}
      plainMessage
      message={(
        <div className="stack-y-4" data-testid="agent-access-change-confirm">
          <Text.Sans size="body" variant="muted">{helperText(formatMessage({ id: body ?? copy.body }), { why: "consequence", about: "app agent access" })}</Text.Sans>
          {count > 0 ? (
            <AgentList
              title={formatMessage({ id: copy.first }, { count })}
              hint={formatMessage({ id: copy.firstHint })}
              agents={changing}
              testId="agent-access-change-changing"
            />
          ) : null}
          {staying.length > 0 ? (
            <AgentList
              title={formatMessage({ id: copy.second }, { count: staying.length })}
              hint={formatMessage({ id: copy.secondHint })}
              agents={staying}
              testId="agent-access-change-staying"
            />
          ) : null}
        </div>
      )}
      confirmLabel={count > 0 ? formatMessage({ id: copy.confirm }, { count }) : formatMessage({ id: "apps.detail.access.confirm.switch" })}
      loadingLabel={formatMessage({ id: "apps.detail.access.confirm.working" })}
      confirmVariant={direction === "off" ? "warning" : "primary"}
      confirmTestId="agent-access-change-confirm-button"
      initialFocus="cancel"
      layer={1}
      closeOnConfirm
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}
