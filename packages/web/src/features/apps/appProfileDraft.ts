// The App editor's profile (one-line description, privacy policy, support,
// example requests, what it keeps) as a draft: what the form holds, what a save sends, and the shared rules
// (appProfile.ts) worded for each field. AppProfileFields.tsx draws it.
import { useMemo, useState } from "react";
import type { IntlShape } from "react-intl";
import {
  APP_DATA_ACCESS_SUMMARY_MAX_CODE_POINTS,
  APP_EXAMPLE_MAX_CODE_POINTS,
  APP_EXAMPLES_MAX_COUNT,
  APP_SUMMARY_MAX_CODE_POINTS,
  AppProfileValidationError,
  normalizeAppDataAccessSummary,
  normalizeAppExamples,
  normalizeAppPrivacyPolicyUrl,
  normalizeAppSummary,
  normalizeAppSupportUrl,
} from "@botiverse/raft-shared";

/** An App record's profile fields, as GET /integrations/clients sends them (absent from older servers). */
type AppProfileRecord = {
  summary?: string | null;
  privacyPolicyUrl?: string | null;
  supportUrl?: string | null;
  examples?: readonly string[];
  dataAccessSummary?: string | null;
};

/**
 * The editor's values: the one-line description (its cards), the two addresses and what it keeps as typed, and one
 * box per example (at least one, at most APP_EXAMPLES_MAX_COUNT).
 */
export type AppProfileDraft = {
  summary: string;
  privacyPolicyUrl: string;
  supportUrl: string;
  examples: string[];
  dataAccessSummary: string;
};

/** The form's rows for an App's stored profile: a box per example it has, or one empty box (Add example adds more). */
export function appProfileDraft(record: AppProfileRecord | null): AppProfileDraft {
  const examples = [...(record?.examples ?? [])].slice(0, APP_EXAMPLES_MAX_COUNT);
  if (examples.length === 0) examples.push("");
  return {
    summary: record?.summary ?? "",
    privacyPolicyUrl: record?.privacyPolicyUrl ?? "",
    supportUrl: record?.supportUrl ?? "",
    examples,
    dataAccessSummary: record?.dataAccessSummary ?? "",
  };
}

/** What the editor sends: an empty text or address clears it (null), empty boxes are left out. */
export function appProfilePayload(draft: AppProfileDraft) {
  return {
    summary: draft.summary.trim() || null,
    privacyPolicyUrl: draft.privacyPolicyUrl.trim() || null,
    supportUrl: draft.supportUrl.trim() || null,
    examples: draft.examples.map((example) => example.trim()).filter(Boolean),
    dataAccessSummary: draft.dataAccessSummary.trim() || null,
  };
}

/**
 * What a save sends: only the fields that differ from the App's stored profile (`record`; null for a new App, so
 * only what was filled in). A form that touched none sends none, so saving other fields works against a server
 * that doesn't know them yet (its PATCH refuses a field it doesn't read).
 */
export function appProfileChanges(
  draft: AppProfileDraft,
  record: AppProfileRecord | null,
): Partial<ReturnType<typeof appProfilePayload>> {
  const next = appProfilePayload(draft);
  const examplesBefore = record?.examples ?? [];
  const examplesChanged = next.examples.length !== examplesBefore.length || next.examples.some((example, index) => example !== examplesBefore[index]);
  return {
    ...(next.summary !== (record?.summary ?? null) ? { summary: next.summary } : {}),
    ...(next.privacyPolicyUrl !== (record?.privacyPolicyUrl ?? null) ? { privacyPolicyUrl: next.privacyPolicyUrl } : {}),
    ...(next.supportUrl !== (record?.supportUrl ?? null) ? { supportUrl: next.supportUrl } : {}),
    ...(examplesChanged ? { examples: next.examples } : {}),
    ...(next.dataAccessSummary !== (record?.dataAccessSummary ?? null) ? { dataAccessSummary: next.dataAccessSummary } : {}),
  };
}

/** One more empty example box, while there is room for one. */
export function withAnotherExample(draft: AppProfileDraft): AppProfileDraft {
  return draft.examples.length < APP_EXAMPLES_MAX_COUNT ? { ...draft, examples: [...draft.examples, ""] } : draft;
}

export type AppProfileErrors = {
  summary: string | null;
  privacyPolicyUrl: string | null;
  supportUrl: string | null;
  /** One per box, null where it is fine. */
  examples: (string | null)[];
  dataAccessSummary: string | null;
};

function problemOf(check: () => unknown): AppProfileValidationError | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof AppProfileValidationError) return error;
    throw error;
  }
}

/**
 * The editor's checks, the shared rules the server applies (appProfile.ts),
 * worded for each field: what to change, under the field it is about.
 */
export function appProfileErrors(draft: AppProfileDraft, formatMessage: IntlShape["formatMessage"]): AppProfileErrors {
  const privacy = problemOf(() => normalizeAppPrivacyPolicyUrl(draft.privacyPolicyUrl));
  const support = problemOf(() => normalizeAppSupportUrl(draft.supportUrl));
  const summary = problemOf(() => normalizeAppSummary(draft.summary));
  const keeps = problemOf(() => normalizeAppDataAccessSummary(draft.dataAccessSummary));
  return {
    summary: summary ? formatMessage(
      { id: summary.problem === "too_long" ? "settings.connectedApps.summaryTooLong" : summary.problem === "blank" ? "settings.connectedApps.textBlank" : "settings.connectedApps.summaryNotOneLine" },
      { limit: APP_SUMMARY_MAX_CODE_POINTS },
    ) : null,
    privacyPolicyUrl: privacy ? formatMessage({ id: "settings.connectedApps.privacyPolicyUrlInvalid" }) : null,
    supportUrl: support ? formatMessage({ id: "settings.connectedApps.supportUrlInvalid" }) : null,
    // Each box on its own, so the message sits under the one to change.
    examples: draft.examples.map((example) => {
      const problem = problemOf(() => normalizeAppExamples([example]));
      if (!problem) return null;
      if (problem.problem === "example_too_long") return formatMessage({ id: "settings.connectedApps.exampleTooLong" }, { limit: APP_EXAMPLE_MAX_CODE_POINTS });
      return formatMessage({ id: problem.problem === "example_blank" ? "settings.connectedApps.exampleBlank" : "settings.connectedApps.exampleNotOneLine" });
    }),
    dataAccessSummary: keeps ? formatMessage(
      { id: keeps.problem === "too_long" ? "settings.connectedApps.dataAccessSummaryTooLong" : keeps.problem === "blank" ? "settings.connectedApps.textBlank" : "settings.connectedApps.dataAccessSummaryNotPlain" },
      { limit: APP_DATA_ACCESS_SUMMARY_MAX_CODE_POINTS },
    ) : null,
  };
}

export function hasAppProfileErrors(errors: AppProfileErrors): boolean {
  return Boolean(errors.summary || errors.privacyPolicyUrl || errors.supportUrl || errors.examples.some(Boolean) || errors.dataAccessSummary);
}

/** The editor's profile draft and its errors, as typed (`invalid`: a save waits until they're fixed). */
export function useAppProfileDraft(formatMessage: IntlShape["formatMessage"]) {
  const [draft, setDraft] = useState<AppProfileDraft>(() => appProfileDraft(null));
  const errors = useMemo(() => appProfileErrors(draft, formatMessage), [draft, formatMessage]);
  return { draft, setDraft, errors, invalid: hasAppProfileErrors(errors) };
}
