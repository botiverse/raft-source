// The App editor's profile (privacy policy, support, example requests) as a
// draft: what the form holds, what a save sends, and the shared rules
// (appProfile.ts) worded for each field. AppProfileFields.tsx draws it.
import { useMemo, useState } from "react";
import type { IntlShape } from "react-intl";
import {
  APP_EXAMPLE_MAX_CODE_POINTS,
  APP_EXAMPLES_MAX_COUNT,
  AppProfileValidationError,
  normalizeAppExamples,
  normalizeAppPrivacyPolicyUrl,
  normalizeAppSupportUrl,
} from "@botiverse/raft-shared";

/** An App record's profile fields, as GET /integrations/clients sends them (absent from older servers). */
type AppProfileRecord = { privacyPolicyUrl?: string | null; supportUrl?: string | null; examples?: readonly string[] };

/** The editor's values: the two addresses as typed, and one box per example (always APP_EXAMPLES_MAX_COUNT). */
export type AppProfileDraft = {
  privacyPolicyUrl: string;
  supportUrl: string;
  examples: string[];
};

/** The form's rows for an App's stored profile: its examples, then empty boxes up to the limit. */
export function appProfileDraft(record: AppProfileRecord | null): AppProfileDraft {
  const examples = [...(record?.examples ?? [])].slice(0, APP_EXAMPLES_MAX_COUNT);
  while (examples.length < APP_EXAMPLES_MAX_COUNT) examples.push("");
  return { privacyPolicyUrl: record?.privacyPolicyUrl ?? "", supportUrl: record?.supportUrl ?? "", examples };
}

/** What the editor sends: empty addresses clear them (null), empty boxes are left out. */
export function appProfilePayload(draft: AppProfileDraft) {
  return {
    privacyPolicyUrl: draft.privacyPolicyUrl.trim() || null,
    supportUrl: draft.supportUrl.trim() || null,
    examples: draft.examples.map((example) => example.trim()).filter(Boolean),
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
    ...(next.privacyPolicyUrl !== (record?.privacyPolicyUrl ?? null) ? { privacyPolicyUrl: next.privacyPolicyUrl } : {}),
    ...(next.supportUrl !== (record?.supportUrl ?? null) ? { supportUrl: next.supportUrl } : {}),
    ...(examplesChanged ? { examples: next.examples } : {}),
  };
}

export type AppProfileErrors = {
  privacyPolicyUrl: string | null;
  supportUrl: string | null;
  /** One per box, null where it is fine. */
  examples: (string | null)[];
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
  return {
    privacyPolicyUrl: privacy ? formatMessage({ id: "settings.connectedApps.privacyPolicyUrlInvalid" }) : null,
    supportUrl: support ? formatMessage({ id: "settings.connectedApps.supportUrlInvalid" }) : null,
    // Each box on its own, so the message sits under the one to change.
    examples: draft.examples.map((example) => {
      const problem = problemOf(() => normalizeAppExamples([example]));
      if (!problem) return null;
      if (problem.problem === "example_too_long") return formatMessage({ id: "settings.connectedApps.exampleTooLong" }, { limit: APP_EXAMPLE_MAX_CODE_POINTS });
      return formatMessage({ id: problem.problem === "example_blank" ? "settings.connectedApps.exampleBlank" : "settings.connectedApps.exampleNotOneLine" });
    }),
  };
}

export function hasAppProfileErrors(errors: AppProfileErrors): boolean {
  return Boolean(errors.privacyPolicyUrl || errors.supportUrl || errors.examples.some(Boolean));
}

/** The editor's profile draft and its errors, as typed (`invalid`: a save waits until they're fixed). */
export function useAppProfileDraft(formatMessage: IntlShape["formatMessage"]) {
  const [draft, setDraft] = useState<AppProfileDraft>(() => appProfileDraft(null));
  const errors = useMemo(() => appProfileErrors(draft, formatMessage), [draft, formatMessage]);
  return { draft, setDraft, errors, invalid: hasAppProfileErrors(errors) };
}
