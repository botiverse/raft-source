// Where a question card's form is filled in (question-card spec §5.9), kept
// apart from actionCardSpecBuilder so the agent's prepare receipt
// (agentOps/actions.ts) can say why without loading the builder's graph.
import type { ActionCardFormPlacement } from "./actionCardSpec";
import type { QuestionAskAction } from "./actionCards";
import { searchSnippetCharWidth } from "./searchSnippet";

/**
 * When a question card is answered on the card itself (question-card spec
 * §5.9): at most 3 questions, every one a choice (single or multiple; Other…
 * is the card's own row and its input shows only once chosen), each option's
 * label at most 32 columns wide (a CJK or fullwidth character takes two), so
 * on a 390-wide phone an option is one line, and no `pages` (an agent that
 * pages its questions gets the sheet it asked for). The spec's other two
 * conditions, at most 5 options and none with a description, hold for every
 * question card (QUESTION_ASK_LIMITS: 4 options; options take no description).
 */
export const QUESTION_ASK_INLINE_LIMITS = { questions: 3, optionLabelColumns: 32 } as const;

/** Where a question card's form is filled in: `inline` on the card (QUESTION_ASK_INLINE_LIMITS), else the sheet. */
export function questionAskPlacement(action: Pick<QuestionAskAction, "questions" | "pages">): ActionCardFormPlacement {
  return questionAskSheetReasons(action).length === 0 ? "inline" : "sheet";
}

/** Why a question card goes to the sheet, one entry per limit it passes (QUESTION_ASK_INLINE_LIMITS); none when it is inline. */
export type QuestionAskSheetReason =
  | { kind: "pages" }
  | { kind: "questions"; count: number }
  | { kind: "text"; questionId: string }
  | { kind: "label"; label: string; columns: number };

export function questionAskSheetReasons(action: Pick<QuestionAskAction, "questions" | "pages">): QuestionAskSheetReason[] {
  const columns = (text: string) => Array.from(text).reduce((sum, char) => sum + searchSnippetCharWidth(char.codePointAt(0)!), 0);
  const reasons: QuestionAskSheetReason[] = [];
  if (action.pages !== undefined) reasons.push({ kind: "pages" });
  if (action.questions.length > QUESTION_ASK_INLINE_LIMITS.questions) reasons.push({ kind: "questions", count: action.questions.length });
  for (const question of action.questions) {
    if (question.kind === "text") reasons.push({ kind: "text", questionId: question.id });
    for (const option of question.options ?? []) {
      const width = columns(option.label);
      if (width > QUESTION_ASK_INLINE_LIMITS.optionLabelColumns) reasons.push({ kind: "label", label: option.label, columns: width });
    }
  }
  return reasons;
}
