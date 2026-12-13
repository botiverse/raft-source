import { Button, Card, Text, helperText } from "@botiverse/raft-ui";
import type { AppAgentAccessMode } from "@botiverse/raft-shared";
import type { Ref } from "react";
import { useId } from "react";
import { useIntl } from "react-intl";
import { FaceStack } from "../../components/layout/FaceStack";
import AvatarSlot from "../../components/ui/AvatarSlot";

export type AgentAccessCardFace = { agentId: string; avatarUrl: string | null };

/** The columns of the wide card: who, what they sign in as, the agents, and Edit (an MCP App's: no sign-in column). */
const WIDE_COLUMNS = "@2xl:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_auto]";
const WIDE_COLUMNS_NO_SIGN_IN = "@2xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1.2fr)_auto]";

/**
 * "Who can use it"'s card on an App's detail (App detail v6, cindyz 2026-11-30, in place of
 * #wg-apps-ux:#20's range control in the card): who can use it, "All agents" or "N agents", that each
 * signs in as itself, the faces of the agents that can, and Edit, which opens the agents' dialog
 * where the range (All agents / Selected agents, or an App built here's server vouch) and each
 * agent's switch are. Where the card is wide (expanded) it is the design's table, "Who · Signs in
 * as · Agents" over one row; in the panel the same row stacked, Edit at its end. Anyone but an
 * owner or admin reads it with no Edit (`onEdit` absent). `detail`: one more line under who (the
 * agents turned off, for an owner or admin). No agents in the server: that, instead of faces.
 * Hand-rolled grid: raft-ui Table has no row that reflows into a stacked card in a narrow container.
 */
export function AgentAccessCard({ appName, reach, onCount, faces, detail, noAgents, signsInAsItself = true, onEdit, editRef }: {
  /** Edit's name says what it edits ("Edit who can use Hands"): an MCP App's head has an Edit of its own. */
  appName: string;
  reach: AppAgentAccessMode;
  /** Selected agents: how many are on (the title says it). */
  onCount: number;
  faces: readonly AgentAccessCardFace[];
  detail: string | null;
  /** "No agents in {server} yet.", when there are none. */
  noAgents: string | null;
  /**
   * A Raft App's agents sign in as themselves (the line under who, and the wide card's "Signs in as" column); an MCP
   * App's use its accounts, which its Accounts section says: neither.
   */
  signsInAsItself?: boolean;
  onEdit?: () => void;
  editRef?: Ref<HTMLButtonElement>;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const title = reach === "all"
    ? formatMessage({ id: "apps.detail.access.card.all" })
    : formatMessage({ id: "apps.detail.access.card.count" }, { count: onCount });
  const headClass = "hidden px-3.5 py-2 @2xl:block @2xl:border-b @2xl:border-line-hairline @2xl:bg-fill-muted";
  // A column's name: the note's ink (raft-ui Text), as a table head's.
  const head = (id: "apps.detail.access.card.who" | "apps.detail.access.card.signsInAs" | "apps.detail.access.agents") => (
    <Text.Sans size="small" variant="note" render={<div />}>{formatMessage({ id })}</Text.Sans>
  );
  return (
    <div className="@container">
      <Card role="group" aria-labelledby={titleId} data-testid="agent-access-card" data-reach={reach}>
        <div className={`grid grid-cols-[minmax(0,1fr)_auto] ${signsInAsItself ? WIDE_COLUMNS : WIDE_COLUMNS_NO_SIGN_IN}`}>
          {/* The table's head, wide only (a stacked card says it in its own lines). */}
          <div aria-hidden="true" className={headClass}>{head("apps.detail.access.card.who")}</div>
          {signsInAsItself ? <div aria-hidden="true" className={headClass}>{head("apps.detail.access.card.signsInAs")}</div> : null}
          <div aria-hidden="true" className={headClass}>{head("apps.detail.access.agents")}</div>
          <div aria-hidden="true" className={headClass} />

          <div className="col-start-1 row-start-1 min-w-0 px-3.5 pt-3 @2xl:row-start-2 @2xl:py-3">
            <div id={titleId} className="text-callout font-semibold text-foreground" data-testid="agent-access-card-title">{title}</div>
            {signsInAsItself ? (
              <Text.Sans size="small" variant="muted" render={<div />}>
                {helperText(formatMessage({ id: "apps.detail.access.card.eachSignsIn" }), { why: "audience", about: "app agent access" })}
              </Text.Sans>
            ) : null}
            {detail ? <Text.Sans size="small" variant="muted" render={<div />} data-testid="agent-access-card-detail">{helperText(detail, { why: "audience", about: "app agent access" })}</Text.Sans> : null}
          </div>
          {/* What they sign in as: wide only (the line under who says it in the panel). */}
          {signsInAsItself ? (
            <div className="hidden min-w-0 gap-1 px-3.5 py-3 @2xl:col-start-2 @2xl:row-start-2 @2xl:flex @2xl:items-center">
              <span className="sr-only">{formatMessage({ id: "apps.detail.access.card.signsInAs" })}</span>
              <Text.Sans size="small" variant="note">{formatMessage({ id: "apps.detail.access.card.signsInAsAgent" })}</Text.Sans>
            </div>
          ) : null}
          <div className={`col-span-2 col-start-1 row-start-2 min-w-0 px-3.5 pt-2 pb-3 @2xl:col-span-1 ${signsInAsItself ? "@2xl:col-start-3" : "@2xl:col-start-2"} @2xl:flex @2xl:items-center @2xl:py-3`} data-testid="agent-access-card-agents">
            {noAgents ? (
              <Text.Sans size="small" variant="muted" render={<div />} data-testid="agent-access-no-agents">{helperText(noAgents, { why: "recovery", about: "app agent access" })}</Text.Sans>
            ) : faces.length > 0 ? (
              // Decorative: the title says how many.
              <FaceStack still testId="agent-access-card-faces">
                {faces.map((face) => <AvatarSlot key={face.agentId} context="face-stack" type="agent" agentAvatarUrl={face.avatarUrl} />)}
              </FaceStack>
            ) : null}
          </div>
          <div className={`col-start-2 row-start-1 flex items-start justify-end px-3.5 pt-3 ${signsInAsItself ? "@2xl:col-start-4" : "@2xl:col-start-3"} @2xl:row-start-2 @2xl:items-center @2xl:py-3`}>
            {onEdit ? (
              <Button ref={editRef} type="button" variant="outline" size="md" onClick={onEdit} aria-label={formatMessage({ id: "apps.detail.access.editLabel" }, { app: appName })} data-testid="agent-access-choose">
                {formatMessage({ id: "apps.detail.access.edit" })}
              </Button>
            ) : null}
          </div>
        </div>
      </Card>
    </div>
  );
}
