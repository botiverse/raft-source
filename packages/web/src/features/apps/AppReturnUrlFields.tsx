import { useCallback, useId } from "react";
import type { ChangeEvent, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Button, Field, FieldError, Input, Text, helperText } from "@botiverse/raft-ui";
import { Plus, X } from "lucide-react";
import { ConnectedAppEditorSection } from "./connected-apps/ConnectedAppEditorSection";
import { MAX_RETURN_URL_LENGTH, MAX_RETURN_URLS } from "./ownAppReturnUrls";
import type { ReturnUrlRowError, ReturnUrlRows } from "./ownAppReturnUrls";

const RETURN_URL_PLACEHOLDER = "https://example.com/login/callback";

const ROW_ERROR_IDS = {
  duplicate: "apps.detail.own.redirects.duplicate",
  invalid: "apps.detail.own.redirects.invalid",
  tooLong: "apps.detail.own.redirects.tooLong",
  mainEmpty: "apps.detail.own.redirects.mainEmpty",
} as const;

/**
 * Sign-in and permissions › Redirect URLs of an App built here (v33 E2 app-ff-signin, #wg-apps-ux:#42 build-11):
 * one box per return URL, × on each, Add URL up to 5 (slock #17632). The first is the main one; with more than one,
 * a line under it says the others only send people back. A problem shows under its box: a duplicate as it is typed
 * (compared as the server compares them), the rest when Save is pressed, and the server's refusal of a box on that box.
 * Saved with the form's Save: on the tab, or in the editor dialog for a saved App built here and not installed here.
 */
export function OwnAppRedirectUrlsSection({ rows }: { rows: ReturnUrlRows }) {
  const { formatMessage } = useIntl();
  const id = useId();
  const { add, change, remove } = rows;
  // One handler for every box: the box says which it is (`data-key`).
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    change(Number(event.currentTarget.dataset.key), event.target.value);
  }, [change]);
  const handleRemove = useCallback((event: MouseEvent<HTMLButtonElement>) => remove(Number(event.currentTarget.dataset.key)), [remove]);
  // A new box, focused: the one just added is the one to type in.
  const handleAdd = useCallback(() => {
    add();
    window.requestAnimationFrame(() => {
      const inputs = document.querySelectorAll<HTMLInputElement>(`[data-redirects="${id}"] input[type="url"]`);
      inputs[inputs.length - 1]?.focus();
    });
  }, [add, id]);
  const errorText = (error: ReturnUrlRowError) => (typeof error === "string" ? formatMessage({ id: ROW_ERROR_IDS[error] }, { max: MAX_RETURN_URL_LENGTH }) : error.server);
  return (
    <ConnectedAppEditorSection
      sectionId="redirects"
      title={formatMessage({ id: "apps.detail.own.redirects.title" })}
      description={helperText(formatMessage({ id: "apps.detail.own.redirects.hint" }), { why: "consequence", about: "redirect URLs" })}
    >
      <div className="stack-y-2" data-redirects={id} data-testid="own-app-redirect-urls">
        {rows.rows.map((row, index) => {
          const error = rows.errors[index] ?? null;
          const number = index + 1;
          return (
            <Field key={row.key} invalid={error !== null} data-testid="own-app-redirect-url-row">
              <div className="flex items-center gap-2">
                <Input
                  type="url"
                  value={row.value}
                  onChange={handleChange}
                  data-key={row.key}
                  className="min-w-0 flex-1 font-mono"
                  aria-label={formatMessage({ id: "apps.detail.own.redirects.urlAria" }, { number })}
                  aria-invalid={error !== null}
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="own-app-redirect-url"
                  render={<input placeholder={index === 0 ? RETURN_URL_PLACEHOLDER : undefined} />}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  onClick={handleRemove}
                  data-key={row.key}
                  aria-label={formatMessage({ id: "apps.detail.own.redirects.removeAria" }, { number })}
                  data-testid="own-app-redirect-url-remove"
                >
                  <X />
                </Button>
              </div>
              {error !== null ? (
                <FieldError role="alert" match data-testid="own-app-redirect-url-error">{errorText(error)}</FieldError>
              ) : index === 0 && rows.rows.length > 1 ? (
                <Text.Sans size="caption" variant="muted" render={<p />} data-testid="own-app-redirect-url-main">
                  {helperText(formatMessage({ id: "apps.detail.own.redirects.mainNote" }), { why: "consequence", about: "redirect URLs" })}
                </Text.Sans>
              ) : null}
            </Field>
          );
        })}
        {rows.rows.length < MAX_RETURN_URLS ? (
          <Button type="button" variant="ghost" size="md" onClick={handleAdd} data-testid="own-app-redirect-url-add">
            <Plus />
            {formatMessage({ id: "apps.detail.own.redirects.add" })}
          </Button>
        ) : (
          <Text.Sans size="caption" variant="muted" render={<p />} data-testid="own-app-redirect-url-max">
            {helperText(formatMessage({ id: "apps.detail.own.redirects.max" }, { count: MAX_RETURN_URLS }), { why: "recovery", about: "redirect URLs" })}
          </Text.Sans>
        )}
      </div>
    </ConnectedAppEditorSection>
  );
}
