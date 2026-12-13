// The line a question card's frame writes under its title (questions.md, B ·
// The card; cards-in-messages.md, The record line). Waiting for an answer:
// who asks the viewer, or whom it waits for, and how long is left ("Scout is
// asking you · 7 days left", "Waiting for Wendy · 7 days left"); this line is
// where the card says whom it asks, so the body has no For row. When the
// action row already says "Waiting on Wendy to answer" (ActionCardWaitingOnRow),
// the line keeps only the time left (#triage:#696, #proj-raft-ui:#338). Answered and
// folded: the server's record line ("Ava answered Tue 10:00"), the time as
// the header's meta; open, no line under the title: the answers say who
// answered what, and "Answered Tue 10:00" closes them (QuestionCardAnsweredAt,
// #triage:#722). Its reason is one grey note line, not a quote: it is the
// question's own description (QuestionCardReason); its answers, each
// question's text as its label over what was answered (QuestionCardAnswers).

import { useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { MessageActionCardCompletion, MessageActionCardHeaderMeta, MessageActionCardHintLabel, Text } from "@botiverse/raft-ui";
import { useTruncated } from "@botiverse/raft-ui/wip";
import { QUESTION_ASK_FORM_ID, questionElementId } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardRenderedCard, ActionCardSpecEntityRef } from "@botiverse/raft-shared";
import { useAuthStore } from "../../store/authStore";
import { useAgentStore } from "../../store/agentStore";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { ActionCardRichText, ActionCardSpecRenderer } from "./ActionCardSpecRenderer";
import type { ActionCardRenderedTree, ActionCardResultHeadline } from "./ActionCardSpecRenderer";
import { questionReasonText } from "./actionCardTreeParts";
import { CardText } from "../message/CardElements";
import { questionAddresseeId, useQuestionAddresseeName } from "./questionCardAddressee";
import { isQuestionCardPastDeadline } from "./actionCardExpired";
import { formatQuestionWait, questionWaitMinutes } from "./questionWait";

const HOUR_MS = 60 * 60 * 1000;
/** A part after the line's first, as the record line's time follows its text. */
const AFTER_DOT = "before:mx-1 before:content-['·']";
/** The record line's time: its dot and digits one unbroken unit. */
const TIME_AFTER_LINE = `whitespace-nowrap ${AFTER_DOT}`;
/** U+2060: no line break between the record line's last word and its time. */
const WORD_JOINER = "\u2060";

/** Hours until `expiresAt` (null: none, or past), as of `now`. */
function hoursLeft(expiresAt: string | null | undefined, now: number = Date.now()): number | null {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  return Number.isFinite(at) && at > now ? (at - now) / HOUR_MS : null;
}

/** How long the card has left, in one unit (questions.md, Rules): days past a day, hours under it, then under an hour. */
function useTimeLeft(expiresAt: string | null | undefined): string | null {
  const { formatMessage } = useIntl();
  const hours = hoursLeft(expiresAt);
  if (hours === null) return null;
  if (hours >= 24) return formatMessage({ id: "actionCard.question.daysLeft" }, { count: Math.max(1, Math.round(hours / 24)) });
  if (hours >= 1) return formatMessage({ id: "actionCard.question.hoursLeft" }, { count: Math.floor(hours) });
  return formatMessage({ id: "actionCard.question.underHourLeft" });
}

/** The agent a waiting card's form names (its description: who will see the answers), or null. */
function askingAgentRef(card: ActionCardRenderedCard): ActionCardSpecEntityRef | null {
  const description = card.forms && Object.hasOwn(card.forms, QUESTION_ASK_FORM_ID) ? card.forms[QUESTION_ASK_FORM_ID]?.description : undefined;
  const agent = description && typeof description !== "string" ? description.params?.agent : undefined;
  return typeof agent === "object" && agent !== null && agent.kind === "agent" ? agent : null;
}

/**
 * Under an unanswered question's title: "Scout is asking you" to whoever may
 * answer it, "Waiting for Wendy" to anyone else, then the time left; for a
 * card that asks anyone and that this viewer can't answer, `fallback` (why).
 * `rowNamesPerson`: the action row already says "Waiting on Wendy to answer",
 * so the line says only the time left, not her name a second time. Past its
 * `expiresAt` (soft expiry, #triage:#763; the header says Expired) the time
 * left gives way to a line that it can still be answered and the agent gets it.
 */
export function QuestionCardAskLine({ metadata, card, canAnswer, fallback, rowNamesPerson = false }: { metadata: ActionCardMetadata; card: ActionCardRenderedCard; canAnswer: boolean; fallback: ReactNode; rowNamesPerson?: boolean }) {
  const { formatMessage, locale } = useIntl();
  const viewerId = useAuthStore((state) => state.user?.id?.toLowerCase() ?? null);
  // The agent as this viewer's store has it, else the name the card carries (its form names who sees the answers):
  // an agent of another server in a shared channel is not in the store.
  const agentRef = askingAgentRef(card);
  const agentId = (metadata.requesterAgentId ?? agentRef?.id ?? null)?.toLowerCase() ?? null;
  const agent = useAgentStore((state) => (agentId ? state.agents.find((candidate) => candidate.id.toLowerCase() === agentId) : undefined));
  const person = useQuestionAddresseeName(metadata);
  const action = metadata.action;
  const left = useTimeLeft(metadata.expiresAt ?? (action.type === "question:ask" ? action.expiresAt : null));
  const agentName = agent?.displayName || agent?.name || agentRef?.fallback || formatMessage({ id: "actionCard.person.someone" });
  const pastDeadline = action.type === "question:ask" && isQuestionCardPastDeadline(metadata)
    ? <span className="block" data-action-card-past-deadline="">{formatMessage({ id: "actionCard.question.pastDeadlineLine" }, { duration: formatQuestionWait(questionWaitMinutes(action), locale), agent: agentName })}</span>
    : null;
  let line: ReactNode;
  if (canAnswer) {
    line = formatMessage({ id: "actionCard.question.askingYou" }, { agent: agentName });
  } else if (person !== null && questionAddresseeId(metadata) !== viewerId) {
    if (rowNamesPerson) return left ? <span data-action-card-time-left="">{left}</span> : pastDeadline;
    line = formatMessage({ id: "actionCard.question.waitingFor" }, { person });
  } else {
    return <>{fallback}</>;
  }
  return (
    <>
      {line}
      {left ? <span className={AFTER_DOT} data-action-card-time-left="">{left}</span> : null}
      {pastDeadline}
    </>
  );
}

/**
 * Under an answered, folded question's title: the server's record line, then
 * when it was answered (open, the answers carry the time instead:
 * QuestionCardAnsweredAt). The line wraps to two lines at
 * most and the time always shows, after its last word, never starting a
 * line of its own. While the words and the time fit two lines, the time
 * follows the words in the text (a word joiner before it, its dot and digits
 * unbroken); once they don't, the time floats at the end of the second line
 * and the words are cut with an ellipsis before it (a float under a
 * one-line spacer, so the clamp never hides it).
 */
export function QuestionCardRecordLine({ metadata, line }: { metadata: ActionCardMetadata; line: ActionCardResultHeadline }) {
  const { formatMessageTime } = useTimeFormatter();
  const lineRef = useRef<HTMLSpanElement>(null);
  const long = useTruncated(lineRef) === true;
  const at = metadata.executedAt ?? null;
  const time = at ? (
    <MessageActionCardHeaderMeta className={TIME_AFTER_LINE} render={<time dateTime={at} />}>{formatMessageTime(at)}</MessageActionCardHeaderMeta>
  ) : null;
  if (line.type !== "Text") return time;
  const words = <span data-action-card-record-line=""><ActionCardRichText value={line.props.text} /></span>;
  return (
    <span ref={lineRef} className="line-clamp-2 break-words" data-action-card-record-layout={long ? "float" : "inline"}>
      {long && time ? (
        <>
          <span aria-hidden="true" className="float-right h-[1lh] w-0" />
          <span className="clear-right float-right" data-action-card-record-time="">{time}</span>
          {words}
        </>
      ) : (
        <>
          {words}
          {time ? <>{WORD_JOINER}<span data-action-card-record-time="">{time}</span></> : null}
        </>
      )}
    </span>
  );
}

/**
 * A question card's reason, the agent's note on why it asks: one grey note
 * line under the title (questions.md, B · The card), with no Reason label and
 * no quote rule: it is the question's own description, not a quotation
 * (#triage:#722). None when it gave none.
 */
export function QuestionCardReason({ tree }: { tree: ActionCardRenderedTree }) {
  const reason = questionReasonText(tree);
  if (reason === null) return null;
  return (
    <Text.Sans render={<div />} size="small" variant="note" className="text-footnote" data-action-card-question-reason="">
      <ActionCardRichText value={reason} />
    </Text.Sans>
  );
}

/**
 * Under an open answered card's answers: when they were answered, the card's
 * completion line (raft-ui MessageActionCardCompletion, "who did it and when":
 * "Answered · 09:47"), the time following the verb so it reads
 * as the answer's time, not the question's (#triage:#722). None without a time.
 */
export function QuestionCardAnsweredAt({ metadata }: { metadata: ActionCardMetadata }) {
  const { formatMessage } = useIntl();
  const { formatMessageTime } = useTimeFormatter();
  const at = metadata.executedAt ?? null;
  if (!at) return null;
  return (
    <MessageActionCardCompletion data-action-card-question-answered-at="">
      {formatMessage({ id: "actionCard.question.answeredAt" }, { time: <time key="time" dateTime={at}>{formatMessageTime(at)}</time> })}
    </MessageActionCardCompletion>
  );
}

/**
 * The answered card's answers, open (the result without its record line):
 * on a card of several, each question's text as its label (the property
 * label's tier, MessageActionCardHintLabel), its description under it in the
 * hint tier (an approval's record says what was approved, #proj-raft-ui:#341),
 * 4px over what was answered, 12px before the next question, so each reads as
 * one; one question's lines alone (its description is the body's, under the
 * title). A result of another shape is drawn by the spec renderer.
 */
export function QuestionCardAnswers({ tree }: { tree: ActionCardRenderedTree }) {
  const groups = answerGroups(tree);
  if (!groups) return <ActionCardSpecRenderer tree={tree} renderButton={null} />;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-action-card-question-answers="">
      {groups.map((group) => (
        <div key={group.id} className="flex min-w-0 flex-col gap-1" data-action-card-question-answer="">
          {group.question ? (
            <MessageActionCardHintLabel data-action-card-question-label=""><ActionCardRichText value={group.question.props.text} /></MessageActionCardHintLabel>
          ) : null}
          {group.description ? (
            <CardText tone="muted" mono={false} inRow={false} data-action-card-question-description=""><ActionCardRichText value={group.description.props.text} /></CardText>
          ) : null}
          {group.lines.map((line, index) => (
            <CardText key={index} tone="default" mono={false} inRow={false}><ActionCardRichText value={line.props.text} /></CardText>
          ))}
        </div>
      ))}
    </div>
  );
}

type ActionCardTextNode = Extract<ActionCardRenderedTree["elements"][string], { type: "Text" }>;

interface AnswerGroup { id: string; question: ActionCardTextNode | null; description: ActionCardTextNode | null; lines: ActionCardTextNode[] }

/** The answers by question: its text and description (several questions) and its lines; null for a result of another shape. */
function answerGroups(tree: ActionCardRenderedTree): AnswerGroup[] | null {
  const root = tree.elements[tree.root];
  if (root?.type !== "Stack") return null;
  const groups: AnswerGroup[] = [];
  for (const id of root.children ?? []) {
    const node = tree.elements[id];
    if (node?.type === "Text") {
      const last = groups.at(-1);
      if (last && last.question === null) last.lines.push(node);
      else groups.push({ id, question: null, description: null, lines: [node] });
      continue;
    }
    if (node?.type !== "Stack") return null;
    const children = node.children ?? [];
    const texts = children.map((child) => tree.elements[child]);
    if (!texts.every((text): text is ActionCardTextNode => text?.type === "Text")) return null;
    const [question, ...rest] = texts;
    if (!question) continue;
    // Its description, the Text `d_<id>` of the question whose Stack is `a_<id>` (shared questionAnswersResult).
    const described = id.startsWith("a_") && children[1] === questionElementId("d", id.slice(2));
    groups.push({ id, question, description: described ? rest[0]! : null, lines: described ? rest.slice(1) : rest });
  }
  return groups;
}
