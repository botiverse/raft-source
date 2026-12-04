import { useCallback, useId } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { Input, helperText } from "@botiverse/raft-ui";
import { APP_EXAMPLE_MAX_CODE_POINTS, APP_EXAMPLES_MAX_COUNT } from "@botiverse/raft-shared";
import FormField from "../../components/ui/FormField";
import type { AppProfileDraft, AppProfileErrors } from "./appProfileDraft";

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
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label={formatMessage({ id: "settings.connectedApps.privacyPolicyUrlLabel" })} optional error={errors.privacyPolicyUrl ?? undefined}>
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
        <FormField label={formatMessage({ id: "settings.connectedApps.supportUrlLabel" })} optional error={errors.supportUrl ?? undefined}>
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
            // A fixed set of boxes: the position is the identity. Each is named on its own ("Example request 2"):
            // the field's label would otherwise name all three alike.
            <div key={index}>
              <span id={`${exampleId}-${index}`} className="sr-only">
                {formatMessage({ id: "settings.connectedApps.exampleAriaLabel" }, { number: index + 1 })}
              </span>
              <Input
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
        </div>
      </FormField>
    </>
  );
}
