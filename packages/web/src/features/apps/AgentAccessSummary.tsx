import { Button, ListRow, ListRowBody, ListRowDescription } from "@botiverse/raft-ui";
import type { Ref } from "react";
import { useId } from "react";
import { useIntl } from "react-intl";
import { formatNameList } from "../../apps/artifacts";
import { FaceStack } from "../../components/layout/FaceStack";
import AvatarSlot from "../../components/ui/AvatarSlot";
import type { AgentAccessRow } from "./agentAccessRows";
import type { AgentAccessSummary as Summary, SummaryNames } from "./agentAccessSummaryModel";

const NO_FACES: readonly AgentAccessRow[] = [];

/** "DD, Elon and Rosie" in the reader's language (formatNameList), or "DD, Elon and 3 more" (`summaryNames`: two names then). */
function useNames(): (names: SummaryNames) => string {
  const intl = useIntl();
  return ({ names, more }) => (more > 0
    ? intl.formatMessage({ id: "apps.detail.access.summary.more" }, { first: names[0] ?? "", second: names[1] ?? "", count: more })
    : formatNameList(intl, names));
}

function Faces({ rows }: { rows: readonly AgentAccessRow[] }) {
  if (rows.length === 0) return null;
  return (
    // Decorative: the names beside it say who.
    <FaceStack still testId="agent-access-summary-faces">
      {rows.map((row) => <AvatarSlot key={row.agentId} context="face-stack" type="agent" agentAvatarUrl={row.avatarUrl} />)}
    </FaceStack>
  );
}

/**
 * What "Who can use it" keeps of its agents on the installed App's detail (#wg-apps-ux:#20, Kirby's
 * design): one row attached under "Available to" (or the server vouch), in the same card, whose
 * length never depends on how many agents there are, and "Choose agents", which opens the list
 * (`AgentAccessDialog`). It says what the option means: All agents, how many, new ones too, and
 * who is turned off (the first names); Selected agents, the faces and names of the agents that are
 * on, and that new ones start off. Anyone but an owner or admin: how many of their agents can use
 * it, then the same names. A group labelled by the card's title (`labelledBy`).
 */
export function AgentAccessSummary({ summary, labelledBy, onChoose, chooseRef }: {
  summary: Summary;
  /** The card's title: "Available to", or the server vouch's. */
  labelledBy: string;
  onChoose: () => void;
  /** The button: focus goes back to it when the dialog closes. */
  chooseRef: Ref<HTMLButtonElement>;
}) {
  const { formatMessage } = useIntl();
  const formatNames = useNames();
  const descriptionId = useId();

  let headline: string;
  let detail: string | null = null;
  let faces = NO_FACES;
  if (summary.kind === "all") {
    headline = formatMessage({ id: "apps.detail.access.summary.all" }, { count: summary.total });
    if (summary.off) detail = formatMessage({ id: "apps.detail.access.summary.turnedOffFor" }, { count: summary.off.count, names: formatNames(summary.off) });
  } else if (summary.kind === "selected") {
    faces = summary.faces;
    headline = summary.on
      ? formatMessage({ id: "apps.detail.access.summary.selected" }, { names: formatNames(summary.on) })
      : formatMessage({ id: "apps.detail.access.summary.noneOn" });
  } else {
    headline = formatMessage({ id: "apps.detail.access.summary.yours" }, { on: summary.onCount, total: summary.total });
    faces = summary.faces;
    if (summary.names) {
      detail = summary.mode === "all"
        ? formatMessage({ id: "apps.detail.access.summary.turnedOffFor" }, { count: summary.names.count, names: formatNames(summary.names) })
        : formatNames(summary.names);
    }
  }

  return (
    <ListRow
      variant="plain"
      interactive={false}
      attached
      role="group"
      aria-labelledby={labelledBy}
      className="@max-lg:flex-wrap"
      data-testid="agent-access-summary"
      data-kind={summary.kind}
    >
      <ListRowBody>
        <ListRowDescription wrap id={descriptionId}>
          <span className="flex min-w-0 items-center gap-2">
            <Faces rows={faces} />
            <span className="min-w-0" data-testid="agent-access-summary-headline">{headline}</span>
          </span>
          {detail ? <span className="block" data-testid="agent-access-summary-detail">{detail}</span> : null}
        </ListRowDescription>
      </ListRowBody>
      {/* Where the row is narrow (under 32rem of its own width) the button goes under the text, as Available to's control. */}
      <div className="shrink-0 @max-lg:basis-full">
        <Button
          ref={chooseRef}
          variant="outline"
          size="md"
          onClick={onChoose}
          aria-describedby={descriptionId}
          data-testid="agent-access-choose"
        >
          {formatMessage({ id: "apps.detail.access.choose" })}
        </Button>
      </div>
    </ListRow>
  );
}
