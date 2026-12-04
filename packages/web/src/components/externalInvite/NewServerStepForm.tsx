import type { ChangeEvent, FormEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, Input, TextLink } from "@botiverse/raft-ui";
import FormField from "../ui/FormField";
import SlugInput from "../ui/SlugInput";
import { NEW_SERVER_FIELD_ERROR_VALUES } from "./externalInviteAccept";
import type { NewServerFieldErrors } from "./externalInviteAccept";

/**
 * The invite page's Create a new server step (B1's third row), below its
 * title: the name and slug as Create Server takes them, `notices` (what
 * connecting does to the channel, the refusal) above the button, then Back.
 * `keptName`, once a server was created and then refused: the fields lock and
 * the button opens it instead (the caller keeps it).
 */
export function NewServerStepForm({
  name,
  slug,
  onNameChange,
  onSlugChange,
  fieldErrors,
  busy,
  keptName,
  notices,
  onSubmit,
  onOpenKept,
  onBack,
}: {
  name: string;
  slug: string;
  onNameChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onSlugChange: (event: ChangeEvent<HTMLInputElement>) => void;
  fieldErrors: NewServerFieldErrors;
  busy: boolean;
  keptName: string | null;
  notices: ReactNode;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onOpenKept: () => void;
  onBack: () => void;
}) {
  const { formatMessage } = useIntl();
  const kept = keptName !== null;
  return (
    <>
      <form onSubmit={onSubmit} noValidate>
        <div className="mb-6 stack-y-3">
          <FormField
            label={formatMessage({ id: "pages.serverSelector.serverNameLabel" })}
            htmlFor="external-invite-new-server-name"
            error={fieldErrors.name ? formatMessage({ id: fieldErrors.name }, NEW_SERVER_FIELD_ERROR_VALUES) : undefined}
          >
            <Input
              id="external-invite-new-server-name"
              type="text"
              value={name}
              onChange={onNameChange}
              placeholder={formatMessage({ id: "pages.serverSelector.serverNamePlaceholderTeam" })}
              aria-invalid={fieldErrors.name ? true : undefined}
              disabled={busy || kept}
              autoFocus
            />
          </FormField>
          <FormField
            label={formatMessage({ id: "pages.serverSelector.serverUrlLabel" })}
            htmlFor="external-invite-new-server-slug"
            error={fieldErrors.slug ? formatMessage({ id: fieldErrors.slug }, NEW_SERVER_FIELD_ERROR_VALUES) : undefined}
          >
            <SlugInput
              id="external-invite-new-server-slug"
              type="text"
              value={slug}
              onChange={onSlugChange}
              aria-invalid={fieldErrors.slug ? true : undefined}
              disabled={busy || kept}
            />
          </FormField>
        </div>
        {notices}
        <div className="stack-y-3">
          {kept ? (
            <Button type="button" size="xl" variant="accent" className="w-full" onClick={onOpenKept} data-testid="external-invite-open-kept-server">
              {formatMessage({ id: "externalInvite.openServer" }, { target: keptName })}
            </Button>
          ) : (
            <Button
              type="submit"
              size="xl"
              variant="accent"
              className="w-full"
              loading={busy}
              loadingLabel={formatMessage({ id: "externalInvite.newServer.creating" })}
              data-testid="external-invite-new-server-commit"
            >
              {formatMessage({ id: "externalInvite.newServer.commit" })}
            </Button>
          )}
        </div>
      </form>
      <div className="mt-3 text-center">
        <TextLink className="text-footnote" onClick={onBack} disabled={busy}>
          {formatMessage({ id: "externalInvite.back" })}
        </TextLink>
      </div>
    </>
  );
}
