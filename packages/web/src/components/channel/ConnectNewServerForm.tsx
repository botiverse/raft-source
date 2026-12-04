import { Button, Input } from "@botiverse/raft-ui";
import { useCallback, useId, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import { useServerStore } from "../../store/serverStore";
import { useServerNameAndSlug } from "../auth/useServerNameAndSlug";
import Banner from "../ui/Banner";
import FormField from "../ui/FormField";
import SlugInput from "../ui/SlugInput";
import { DialogCardFooter, DialogCommit } from "../ui/NarrowDialog";
import {
  NEW_SERVER_FIELD_ERROR_VALUES,
  apiErrorServerId,
  newServerFieldErrors,
  newServerInputRefusal,
  refusalAsError,
  refusalMessageText,
} from "../externalInvite/externalInviteAccept";
import type { NewServerFieldErrors } from "../externalInvite/externalInviteAccept";
import { connectNewServer, memberConnectRequestError } from "./memberConnect";

/**
 * Connect your servers' "Create a server and connect" (the Guest's entry from
 * Add member, cindyz): a name and slug as Create Server takes them
 * (useServerNameAndSlug, the same checks before asking), then POST
 * /channels/:id/connect-new-server. The new server connected, or connecting
 * while a private channel is shared: `onConnected`, and the dialog says so as
 * its own connect does. Created, then refused: the server is the caller's;
 * the banner says so with the refusal, and the server list is read again.
 */
export function ConnectNewServerForm({ channelId, channel, onBack, onConnected }: {
  channelId: string;
  /** With its #. */
  channel: string;
  onBack: () => void;
  onConnected: (server: { id: string; name: string }, state: "connected" | "connecting") => void;
}) {
  const { formatMessage } = useIntl();
  const nameId = useId();
  const slugId = useId();
  const { name, slug, handleNameChange, handleSlugChange } = useServerNameAndSlug();
  const [fieldErrors, setFieldErrors] = useState<NewServerFieldErrors>({});
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [kept, setKept] = useState(false);

  const onNameChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFieldErrors({});
    handleNameChange(event);
  }, [handleNameChange]);
  const onSlugChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFieldErrors((current) => ({ ...current, slug: undefined }));
    handleSlugChange(event);
  }, [handleSlugChange]);

  const submit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (busy || kept) return;
    const trimmed = name.trim();
    const invalid = newServerFieldErrors(trimmed, slug);
    if (invalid.name || invalid.slug) {
      setLines([]);
      setFieldErrors(invalid);
      return;
    }
    setFieldErrors({});
    setLines([]);
    setBusy(true);
    const values = { channel, target: trimmed };
    const keep = (refusal: unknown) => {
      setKept(true);
      void useServerStore.getState().loadServers({ fresh: true, listOnly: true }).catch(() => undefined);
      setLines([
        formatMessage({ id: "externalInvite.newServer.kept" }, values),
        refusalMessageText(memberConnectRequestError(refusal), formatMessage, values),
      ]);
    };
    try {
      const { serverId, servers } = await connectNewServer(channelId, { name: trimmed, slug });
      setBusy(false);
      const outcome = servers.find((row) => row.serverId === serverId) ?? servers[0];
      if (outcome?.state === "connected" || outcome?.state === "connecting") {
        void useServerStore.getState().loadServers({ fresh: true, listOnly: true }).catch(() => undefined);
        onConnected({ id: serverId, name: trimmed }, outcome.state);
        return;
      }
      keep(outcome?.state === "refused" ? refusalAsError(outcome) : null);
    } catch (err) {
      setBusy(false);
      if (apiErrorServerId(err)) {
        keep(err);
        return;
      }
      const refused = newServerInputRefusal(err, trimmed, slug);
      if (refused) {
        setFieldErrors(refused);
        return;
      }
      setLines([refusalMessageText(memberConnectRequestError(err), formatMessage, values)]);
    }
  }, [busy, kept, name, slug, channel, channelId, formatMessage, onConnected]);

  const fieldError = (id: NewServerFieldErrors["name"]) => id ? formatMessage({ id }, NEW_SERVER_FIELD_ERROR_VALUES) : undefined;

  return (
    <form onSubmit={submit} noValidate className="stack-y-4 md:pointer-fine:stack-y-3" data-testid="member-connect-new-server">
      {lines.length > 0 && (
        <Banner intent="warning" data-testid="member-connect-new-server-error">
          {lines.map((line, index) => <p key={index}>{line}</p>)}
        </Banner>
      )}
      <FormField label={formatMessage({ id: "pages.serverSelector.serverNameLabel" })} htmlFor={nameId} error={fieldError(fieldErrors.name)}>
        <Input
          id={nameId}
          type="text"
          value={name}
          onChange={onNameChange}
          placeholder={formatMessage({ id: "pages.serverSelector.serverNamePlaceholderTeam" })}
          aria-invalid={fieldErrors.name ? true : undefined}
          disabled={busy || kept}
          autoFocus
        />
      </FormField>
      <FormField label={formatMessage({ id: "pages.serverSelector.serverUrlLabel" })} htmlFor={slugId} error={fieldError(fieldErrors.slug)}>
        <SlugInput
          id={slugId}
          type="text"
          value={slug}
          onChange={onSlugChange}
          aria-invalid={fieldErrors.slug ? true : undefined}
          disabled={busy || kept}
        />
      </FormField>
      <DialogCardFooter>
        <Button size="lg" variant="ghost" type="button" onClick={onBack} disabled={busy}>
          {formatMessage({ id: "externalInvite.back" })}
        </Button>
        <DialogCommit>
          {(inHead) => (
            <Button
              size={inHead ? "md" : "lg"}
              variant="primary"
              type="submit"
              disabled={kept}
              loading={busy}
              loadingLabel={formatMessage({ id: "externalInvite.newServer.creating" })}
              data-testid="member-connect-new-server-commit"
            >
              {formatMessage({ id: "externalInvite.newServer.commit" })}
            </Button>
          )}
        </DialogCommit>
      </DialogCardFooter>
    </form>
  );
}
