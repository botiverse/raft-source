import { ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowSubtitle, ListRowTitle, Spinner, TextLink, helperText } from "@botiverse/raft-ui";
import type { MemberAttachedComputer, MemberRemovalImpact } from "@botiverse/raft-shared";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { Link } from "react-router-dom";
import { useServerStore } from "../../store/serverStore";
import { computerPath, opensComputerInPanel } from "../../utils/computerPanel";
import Banner from "../ui/Banner";
import { removalBlockedByComputers } from "./useMemberRemovalImpact";
import type { MemberRemovalImpactState } from "./useMemberRemovalImpact";

/**
 * The impact part of the confirmation, or nothing when there is none. With
 * `memberName` it is the Remove dialog's and names the member; without, the
 * Leave dialog's, which speaks of the Computers you attached.
 *
 * While the person is the Attached by of live Computers here it says the
 * leave or removal waits for them, and lists each (its agents, and how many
 * are other people's) with Delete Computer, which opens the Computer (its
 * page has the delete). Handing a Computer over has no entry yet, so it is
 * not offered. The Remove dialog (`disconnectsOnConfirm`) lists them without
 * the link, each saying it can't be reconnected afterwards, and adds that
 * confirming disconnects them (their keys revoked; agents stay, offline) and
 * then removes the person. Otherwise only legacy machines go offline: the line
 * names them and how their agents come back.
 *
 * `banner`: put a non-zero impact in its own warning Banner (the Leave dialog,
 * whose message has no frame); otherwise it is a paragraph inside the caller's
 * frame (the Remove dialog's danger banner, so the dialog keeps one banner).
 */
export function MemberRemovalImpactNote({
  state,
  memberName,
  banner = false,
  disconnectsOnConfirm = false,
}: {
  state: MemberRemovalImpactState;
  memberName?: string;
  banner?: boolean;
  /** The Remove dialog's confirm disconnects the listed Computers, then removes the member. */
  disconnectsOnConfirm?: boolean;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;

  if (state.kind === "none") return null;
  if (state.kind === "loading") {
    return (
      <p className="mt-2 flex items-center gap-2" data-testid="member-removal-impact-loading">
        <Spinner size="xs" aria-hidden="true" />
        {formatMessage({ id: "member.removalImpact.loading" })}
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <p className="mt-2" data-testid="member-removal-impact-failed">
        {formatMessage({ id: "member.removalImpact.failed" })}
      </p>
    );
  }

  const blocking = removalBlockedByComputers(state);
  if (blocking.length > 0) {
    const values = {
      computers: blocking.length,
      agents: blocking.reduce((sum, computer) => sum + computer.agentCount, 0),
      names: formatNames(intl, blocking.map((computer) => computer.name), blocking.length),
    };
    const line = memberName !== undefined
      ? formatMessage({ id: "member.removalImpact.remove" }, { ...values, name: memberName })
      : formatMessage({ id: "member.removalImpact.leave" }, values);
    const content = (
      <>
        <p data-testid="member-removal-impact-line">{line}</p>
        <BlockingComputerList computers={blocking} disconnects={disconnectsOnConfirm} />
        {disconnectsOnConfirm && memberName !== undefined && (
          <p className="mt-2" data-testid="member-removal-impact-disconnects">
            {formatMessage({ id: "member.removalImpact.removeDisconnects" }, { name: memberName })}
          </p>
        )}
      </>
    );
    if (banner) {
      return (
        <Banner intent="warning" withIcon live={false} className="mt-3" data-testid="member-removal-impact">
          {content}
        </Banner>
      );
    }
    return <div className="mt-2" data-testid="member-removal-impact">{content}</div>;
  }

  const { computers, othersAgents } = state.impact;
  if (computers <= 0) return null;
  const names = formatImpactComputerNames(intl, state.impact);
  const computersLine = memberName !== undefined
    ? formatMessage({ id: "member.removalImpact.removeOffline" }, { name: memberName, computers, names })
    : formatMessage({ id: "member.removalImpact.leaveOffline" }, { computers, names });
  const text = othersAgents > 0
    ? formatMessage({ id: "member.removalImpact.withOthersAgents" }, {
      computersLine,
      othersLine: formatMessage({ id: "member.removalImpact.othersAgents" }, { count: othersAgents }),
    })
    : computersLine;

  // How they come back (Warden, 2026-11-09): the same for leaving and removing.
  const recover = formatMessage({ id: "member.removalImpact.recover" }, { computers });

  if (banner) {
    return (
      <Banner intent="warning" withIcon live={false} className="mt-3" data-testid="member-removal-impact">
        <p data-testid="member-removal-impact-line">{text}</p>
        <p className="mt-1" data-testid="member-removal-impact-recover">{recover}</p>
      </Banner>
    );
  }
  return (
    <>
      <p className="mt-2" data-testid="member-removal-impact">{text}</p>
      <p className="mt-1" data-testid="member-removal-impact-recover">{recover}</p>
    </>
  );
}

/**
 * The Computers in the way, one display-only row each: its name, its agents
 * and how many are other people's, and Delete Computer, which opens the
 * Computer (its page or side panel) where it is deleted. `disconnects` (the
 * Remove dialog's one-step removal): no link; each says it can't be
 * reconnected afterwards.
 */
function BlockingComputerList({ computers, disconnects }: { computers: readonly MemberAttachedComputer[]; disconnects: boolean }) {
  const { formatMessage } = useIntl();
  const slug = useServerStore((s) => s.current?.slug);
  return (
    <ListRowGroup className="mt-2" data-testid="member-removal-impact-computers">
      {computers.map((computer) => (
        <ListRow key={computer.id} variant="plain" interactive={false} data-testid="member-removal-impact-computer">
          <ListRowBody>
            <ListRowTitle>{computer.name}</ListRowTitle>
            <ListRowSubtitle>
              {formatMessage({ id: "member.removalImpact.computerAgents" }, { agents: computer.agentCount, others: computer.othersAgentCount })}
            </ListRowSubtitle>
            {disconnects && (
              <ListRowDescription wrap data-testid="member-removal-impact-no-reconnect">
                {formatMessage({ id: "member.removalImpact.computerNoReconnect" })}
              </ListRowDescription>
            )}
          </ListRowBody>
          {!disconnects && slug && computer.machineId && (
            <TextLink render={<Link to={computerPath(`/s/${slug}`, computer.machineId, opensComputerInPanel())} />} data-testid="member-removal-impact-delete-computer">
              {formatMessage({ id: "member.removalImpact.deleteComputer" })}
            </TextLink>
          )}
        </ListRow>
      ))}
    </ListRowGroup>
  );
}

/**
 * The route names at most three Computers; any beyond read as "others"
 * rather than a count, since the counts may run slightly high.
 */
function formatImpactComputerNames(intl: IntlShape, impact: MemberRemovalImpact): string {
  return formatNames(intl, impact.computerNames, impact.computers);
}

/** At most three names, then "others". */
function formatNames(intl: IntlShape, names: readonly string[], total: number): string {
  const shown = names.slice(0, 3);
  return intl.formatList(
    shown.length < total ? [...shown, intl.formatMessage({ id: "member.removalImpact.moreComputers" })] : shown,
    { type: "conjunction" },
  );
}

/**
 * Making someone else an owner, or stepping down from owner yourself: you are
 * the Attached by of Computers here, which you hand over or delete before you
 * can leave later (409 `member_has_computer`). `state` is your own removal
 * impact. Nothing unless you are; a read still going or failed says nothing
 * either, as the change itself is not affected.
 */
export function OwnComputersTransferNote({ state, className = "mt-3" }: { state: MemberRemovalImpactState; className?: string }) {
  const intl = useIntl();
  const blocking = removalBlockedByComputers(state);
  if (blocking.length === 0) return null;
  return (
    <Banner intent="info" withIcon live={false} className={className} data-testid="owner-transfer-computers">
      {intl.formatMessage(
        { id: "member.removalImpact.transfer" },
        { computers: blocking.length, names: formatNames(intl, blocking.map((computer) => computer.name), blocking.length) },
      )}
    </Banner>
  );
}

/**
 * The Leave dialog (Warden, #599 PR B): Computers here you handed over to
 * someone else (`handedOverComputers`). Your Claude and Codex sign-ins on
 * those machines stay in use there until you sign out on each one. It does
 * not hold the leave back. Nothing while the read is going, failed, or there
 * are none (an older server sends no list).
 */
export function HandedOverComputersNote({ state }: { state: MemberRemovalImpactState }) {
  const intl = useIntl();
  const computers = state.kind === "ready" ? state.impact.handedOverComputers ?? [] : [];
  if (computers.length === 0) return null;
  return (
    <Banner intent="warning" withIcon live={false} className="mt-3" data-testid="member-removal-impact-handed-over">
      {helperText(intl.formatMessage(
        { id: "member.removalImpact.handedOver" },
        // Every one named (not "and others"): each is a machine to sign out on.
        { computers: computers.length, names: intl.formatList(computers.map((computer) => computer.name), { type: "conjunction" }) },
      ), { why: "recovery", about: "runtime sign-ins" })}
    </Banner>
  );
}
