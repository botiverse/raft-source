// How long a question card was to wait before its agent was told nobody
// answered (`expiresInMinutes`), as its lines write it: the ended card's
// expired line (QuestionCardEndedLine) and the line of one past its time but
// still open (QuestionCardAskLine, soft expiry, #triage:#763).

/** How long the card waited, in the largest whole unit (3 days, 12 hours, 90 minutes), as the locale writes it. */
export function formatQuestionWait(minutes: number, locale: string): string {
  const [unit, count] = minutes % 1440 === 0 ? ["day", minutes / 1440] as const
    : minutes % 60 === 0 ? ["hour", minutes / 60] as const
      : ["minute", minutes] as const;
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(count);
}

/** The default a card stored without `expiresInMinutes` was prepared under: 7 days (1 day since #triage:#763, always stored). */
const LEGACY_QUESTION_WAIT_MINUTES = 10_080;

/** How long the card was to wait (`expiresInMinutes`); an older stored card without it waited the default of its time. */
export function questionWaitMinutes(action: { expiresInMinutes?: number }): number {
  const minutes = action.expiresInMinutes;
  return typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : LEGACY_QUESTION_WAIT_MINUTES;
}
