import { ListRow, ListRowBody, ListRowChevron, ListRowGroup, ListRowIcon, ListRowSubtitle, ListRowTitle } from "@botiverse/raft-ui";
import { Bot, Plug, Plus } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import DialogCard from "../../components/ui/DialogCard";

type AgentKind = "hosted" | "external";
type Way = { onOpen: () => void; icon: ReactNode; title: string; subtitle: string; testId: string };

/**
 * Add members' Create agent row (task #584, design task #1139) and the
 * dialog it opens to choose how the agent is made (cindyz, #triage:#619: a
 * menu from a list row felt odd, "先展示一个选择创建方式的dialog"). Each
 * way is a place to go, not a choice to submit ("每个选择直接是入口"), so
 * the dialog is DS ListRow in an inset list with a chevron, as the invite
 * page's ways in (InviteWaysIn), with no radio and no Next. The `plain` row
 * and its 20px icon leave the title room on a phone ("Connect an external
 * agent" is cut at 390px beside a 48px IconTile). A row closes it
 * and the caller opens that create dialog, which joins the agent to the
 * channel either way; the close X or the scrim is the way out. The row and
 * the dialog say the same "Add agent"; where a way runs is the row's data,
 * a ListRowSubtitle. A way's name is never cut: its title runs to two
 * lines ("Подключить внешнего агента" at 390px). The create dialog gives focus back to `entryRef`: the
 * chooser that had it is gone (Kirby, #triage:#619).
 */
export function CreateAgentEntry({
  entryRef,
  disabled,
  promoted,
  label,
  autoJoinLine,
  onCreateAgent,
  onConnectExternalAgent,
}: {
  /** The row: the create dialog gives focus back to it, the chooser being gone. */
  entryRef: Ref<HTMLButtonElement>;
  disabled: boolean;
  /** The search found nobody: the row steps up as the next action. */
  promoted: boolean;
  label: string;
  autoJoinLine: string;
  onCreateAgent: () => void;
  onConnectExternalAgent: () => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const open = useCallback(() => setChoosing(true), []);
  const close = useCallback(() => setChoosing(false), []);
  const choose = useCallback((kind: AgentKind) => {
    setChoosing(false);
    if (kind === "hosted") onCreateAgent();
    else onConnectExternalAgent();
  }, [onConnectExternalAgent, onCreateAgent]);

  return (
    <>
      <button
        ref={entryRef}
        type="button"
        onClick={open}
        disabled={disabled}
        aria-haspopup="dialog"
        data-testid="add-member-create-agent-entry"
        className={`flex w-full items-center gap-2.5 rounded-chip px-2.5 py-2 text-left text-foreground enabled:hover:overlay-subtle disabled:cursor-not-allowed disabled:text-foreground-disabled ${
          promoted ? "bg-brand-soft" : ""
        }`}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-sticker border-[1.5px] border-dashed border-foreground-hint text-foreground-hint">
          <Plus size={14} aria-hidden="true" />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-callout font-semibold">{label}</span>
          <span className="truncate text-caption text-foreground-hint">{autoJoinLine}</span>
        </span>
      </button>
      {choosing ? <CreateAgentChooserDialog onChoose={choose} onClose={close} /> : null}
    </>
  );
}

function CreateAgentChooserDialog({ onChoose, onClose }: { onChoose: (kind: AgentKind) => void; onClose: () => void }) {
  const { formatMessage } = useIntl();
  const chooseHosted = useCallback(() => onChoose("hosted"), [onChoose]);
  const chooseExternal = useCallback(() => onChoose("external"), [onChoose]);
  const ways: Way[] = [
    {
      onOpen: chooseHosted,
      icon: <Bot />,
      title: formatMessage({ id: "layout.sidebar.createAgent" }),
      subtitle: formatMessage({ id: "channel.addMembers.addAgent.hostedMeta" }),
      testId: "add-member-create-agent-chooser-hosted",
    },
    {
      onOpen: chooseExternal,
      icon: <Plug />,
      title: formatMessage({ id: "members.page.createAgent.external" }),
      subtitle: formatMessage({ id: "channel.addMembers.addAgent.externalMeta" }),
      testId: "add-member-create-agent-chooser-external",
    },
  ];

  return (
    <DialogCard title={formatMessage({ id: "channel.addMembers.addAgent" })} onClose={onClose} closeOnBackdrop testId="add-member-create-agent-chooser">
      <ListRowGroup>
        {ways.map((way) => (
          <ListRow key={way.testId} variant="plain" onClick={way.onOpen} data-testid={way.testId}>
            <ListRowIcon>{way.icon}</ListRowIcon>
            <ListRowBody>
              <ListRowTitle className="line-clamp-2 whitespace-normal">{way.title}</ListRowTitle>
              <ListRowSubtitle>{way.subtitle}</ListRowSubtitle>
            </ListRowBody>
            <ListRowChevron />
          </ListRow>
        ))}
      </ListRowGroup>
    </DialogCard>
  );
}
