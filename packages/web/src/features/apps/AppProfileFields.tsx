import { useCallback, useId } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { Button, Field, FieldDescription, FieldError, FieldLabel, Input, LabelOptional, Textarea, TextareaCounter, TextareaGroup, helperText } from "@botiverse/raft-ui";
import { Plus } from "lucide-react";
import {
  APP_DATA_ACCESS_SUMMARY_MAX_CODE_POINTS,
  APP_EXAMPLE_MAX_CODE_POINTS,
  APP_EXAMPLES_MAX_COUNT,
  APP_SUMMARY_MAX_CODE_POINTS,
} from "@botiverse/raft-shared";
import FormField from "../../components/ui/FormField";
import { ConnectedAppEditorSection } from "./connected-apps/ConnectedAppEditorSection";
import { withAnotherExample } from "./appProfileDraft";
import type { AppProfileDraft, AppProfileErrors } from "./appProfileDraft";

/** What the shared rules count (appProfile.ts): code points after trimming. */
const countTrimmedCodePoints = (value: string) => Array.from(value.trim()).length;

// Example addresses, the same in every language (as the homepage field's).
const PRIVACY_POLICY_PLACEHOLDER = "https://example.com/privacy";
const SUPPORT_PLACEHOLDER = "https://example.com/help";

/**
 * The App editor's profile fields people read on the App's detail page
 * (App detail v6): its privacy policy, where to get help, and up to three
 * example requests ("Try it"). All optional; an empty one is not shown.
 * Not agent prompt text, so a published App's change shows as saved.
 */
export function AppProfileFields({ draft, errors, onChange }: {
  draft: AppProfileDraft;
  errors: AppProfileErrors;
  onChange: (next: AppProfileDraft) => void;
}) {
  const { formatMessage } = useIntl();
  const exampleId = useId();
  const setPrivacyPolicyUrl = useCallback((event: ChangeEvent<HTMLInputElement>) => onChange({ ...draft, privacyPolicyUrl: event.target.value }), [draft, onChange]);
  const setSupportUrl = useCallback((event: ChangeEvent<HTMLInputElement>) => onChange({ ...draft, supportUrl: event.target.value }), [draft, onChange]);
  // One handler for every box: the box says which it is (`data-index`).
  const setExample = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const index = Number(event.currentTarget.dataset.index);
    const { value } = event.target;
    onChange({ ...draft, examples: draft.examples.map((example, at) => (at === index ? value : example)) });
  }, [draft, onChange]);
  // A new box, focused: the one that was just added is the one to type in.
  const addExample = useCallback(() => {
    onChange(withAnotherExample(draft));
    window.requestAnimationFrame(() => {
      document.getElementById(`${exampleId}-input-${draft.examples.length}`)?.focus();
    });
  }, [draft, exampleId, onChange]);
  const shownUnderBasicInfo = formatMessage({ id: "settings.connectedApps.shownUnderBasicInfo" });
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label={formatMessage({ id: "settings.connectedApps.privacyPolicyUrlLabel" })} optional hint={helperText(shownUnderBasicInfo, { why: "audience", about: "privacy policy" })} error={errors.privacyPolicyUrl ?? undefined}>
          <Input
            type="url"
            value={draft.privacyPolicyUrl}
            onChange={setPrivacyPolicyUrl}
            className="w-full"
            aria-invalid={Boolean(errors.privacyPolicyUrl)}
            data-testid="app-editor-privacy-policy-url"
            render={<input placeholder={PRIVACY_POLICY_PLACEHOLDER} />}
          />
        </FormField>
        <FormField label={formatMessage({ id: "settings.connectedApps.supportUrlLabel" })} optional hint={helperText(shownUnderBasicInfo, { why: "audience", about: "support" })} error={errors.supportUrl ?? undefined}>
          <Input
            type="text"
            value={draft.supportUrl}
            onChange={setSupportUrl}
            className="w-full"
            aria-invalid={Boolean(errors.supportUrl)}
            data-testid="app-editor-support-url"
            render={<input placeholder={SUPPORT_PLACEHOLDER} />}
          />
        </FormField>
      </div>
      <FormField
        label={formatMessage({ id: "settings.connectedApps.examplesLabel" })}
        size="compact"
        optional
        hint={helperText(formatMessage({ id: "settings.connectedApps.examplesHint" }, { count: APP_EXAMPLES_MAX_COUNT, limit: APP_EXAMPLE_MAX_CODE_POINTS }), { why: "audience", about: "example requests" })}
        error={errors.examples.find(Boolean) ?? undefined}
      >
        <div className="stack-y-2">
          {draft.examples.map((example, index) => (
            // Boxes are only added at the end and never removed while the form is open: the position is the identity.
            // Each is named on its own ("Example request 2"): the field's label would otherwise name them all alike.
            <div key={index}>
              <span id={`${exampleId}-${index}`} className="sr-only">
                {formatMessage({ id: "settings.connectedApps.exampleAriaLabel" }, { number: index + 1 })}
              </span>
              <Input
                id={`${exampleId}-input-${index}`}
                type="text"
                value={example}
                onChange={setExample}
                data-index={index}
                className="w-full"
                aria-labelledby={`${exampleId}-${index}`}
                aria-invalid={Boolean(errors.examples[index])}
                data-testid="app-editor-example"
                placeholder={index === 0 ? formatMessage({ id: "settings.connectedApps.examplePlaceholder" }) : undefined}
              />
            </div>
          ))}
          {draft.examples.length < APP_EXAMPLES_MAX_COUNT ? (
            <Button type="button" variant="ghost" size="md" onClick={addExample} data-testid="app-editor-add-example">
              <Plus />
              {formatMessage({ id: "settings.connectedApps.addExample" })}
            </Button>
          ) : null}
        </div>
      </FormField>
    </>
  );
}

type AppProfileFieldProps = {
  draft: AppProfileDraft;
  errors: AppProfileErrors;
  onChange: (next: AppProfileDraft) => void;
};

/**
 * The one line an App's cards show (v33 E2 app-ff-listing, "One-line description"; a card without one shows the
 * description). One line of at most APP_SUMMARY_MAX_CODE_POINTS, counted as the server does; the counter is
 * raft-ui's (it has none for a one-line field, so the textarea's, in its group).
 */
export function AppSummaryField({ draft, errors, onChange }: AppProfileFieldProps) {
  const { formatMessage } = useIntl();
  const id = useId();
  const setSummary = useCallback((event: ChangeEvent<HTMLInputElement>) => onChange({ ...draft, summary: event.target.value }), [draft, onChange]);
  return (
    <FormField label={formatMessage({ id: "settings.connectedApps.summaryLabel" })} optional hint={helperText(formatMessage({ id: "settings.connectedApps.summaryHint" }), { why: "audience", about: "one-line description" })} error={errors.summary ?? undefined}>
      <TextareaGroup>
        <Input
          type="text"
          value={draft.summary}
          onChange={setSummary}
          className="w-full"
          aria-invalid={Boolean(errors.summary)}
          aria-describedby={`${id}-count`}
          data-testid="app-editor-summary"
        />
        <TextareaCounter id={`${id}-count`} count={countTrimmedCodePoints(draft.summary)} limit={APP_SUMMARY_MAX_CODE_POINTS} data-testid="app-editor-summary-count" />
      </TextareaGroup>
    </FormField>
  );
}

/**
 * What the App keeps about the people and agents who use it, in the developer's words: the detail's "What it keeps
 * itself" under Privacy and permissions (v33 E2 app-ff-listing, Privacy › "What it keeps"). Plain text that keeps its
 * lines, at most APP_DATA_ACCESS_SUMMARY_MAX_CODE_POINTS. Takes effect as saved, like the privacy policy.
 */
function AppDataAccessSummaryField({ draft, errors, onChange }: AppProfileFieldProps) {
  const { formatMessage } = useIntl();
  const id = useId();
  const setKeeps = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => onChange({ ...draft, dataAccessSummary: event.target.value }), [draft, onChange]);
  const error = errors.dataAccessSummary;
  // raft-ui's Field parts, not FormField: a native textarea isn't a base-ui control, so it names its own message
  // (the hint, or the error in its place) and its counter in aria-describedby.
  return (
    <Field invalid={Boolean(error)}>
      <FieldLabel size="md" htmlFor={`${id}-input`}>
        {formatMessage({ id: "settings.connectedApps.dataAccessSummaryLabel" })}
        <LabelOptional className="ml-1">{formatMessage({ id: "ui.formField.optional" })}</LabelOptional>
      </FieldLabel>
      <TextareaGroup>
        <Textarea
          id={`${id}-input`}
          value={draft.dataAccessSummary}
          onChange={setKeeps}
          rows={3}
          className="resize-none"
          data-invalid={Boolean(error) || undefined}
          aria-describedby={`${id}-message ${id}-count`}
          data-testid="app-editor-data-access-summary"
        />
        <TextareaCounter id={`${id}-count`} count={countTrimmedCodePoints(draft.dataAccessSummary)} limit={APP_DATA_ACCESS_SUMMARY_MAX_CODE_POINTS} data-testid="app-editor-data-access-summary-count" />
      </TextareaGroup>
      {error ? (
        <FieldError id={`${id}-message`} role="alert" match>{error}</FieldError>
      ) : (
        <FieldDescription id={`${id}-message`}>
          {helperText(formatMessage({ id: "settings.connectedApps.dataAccessSummaryHint" }), { why: "audience", about: "what it keeps" })}
        </FieldDescription>
      )}
    </Field>
  );
}

/** The editor's Privacy section (v33 E2 app-ff-listing, after the profile; #wg-apps-ux:#42 build-07): what it keeps. */
export function AppPrivacySection(props: AppProfileFieldProps) {
  const { formatMessage } = useIntl();
  return (
    <ConnectedAppEditorSection sectionId="privacy" title={formatMessage({ id: "settings.connectedApps.section.privacy" })}>
      <AppDataAccessSummaryField {...props} />
    </ConnectedAppEditorSection>
  );
}
