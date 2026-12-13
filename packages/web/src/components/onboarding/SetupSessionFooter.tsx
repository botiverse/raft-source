import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { useServerStore } from "../../store/serverStore";
import { Button, TextLink } from "@botiverse/raft-ui";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { PHONE_MEDIA_QUERY } from "../ui/NarrowDialog";

/** How an escape link is drawn: with a mouse a quiet link; on a phone an outline
 * Button when it is the only one, a ghost Button when it shares the row. */
type EscapeLinkForm = "link" | "alone" | "row";

function EscapeLink({ form, children, ...props }: {
  form: EscapeLinkForm;
  onClick: () => void;
  disabled: boolean;
  "data-testid": string;
  "data-switch-server-through"?: "";
  children: ReactNode;
}) {
  if (form === "link") return <TextLink {...props}>{children}</TextLink>;
  return (
    <Button
      {...props}
      type="button"
      variant={form === "alone" ? "default" : "ghost"}
      size="md"
      // In the row each takes an equal share, so a long label wraps rather than
      // losing its end ("Configuración del servidor", three links on staging).
      className={form === "alone" ? "w-full md:w-auto" : "h-auto min-h-control-small min-w-0 py-1 whitespace-normal"}
    >
      {children}
    </Button>
  );
}

/**
 * Shared escape links for every blocking server-setup surface. Setup may make
 * you finish before chatting, but it must never lock the owner out of the
 * server's own settings, where Delete lives. The setup gate stays down on
 * settings routes, so this link actually lands somewhere usable (task #246;
 * replaces the in-modal Delete from task #141).
 */
export default function SetupSessionFooter({
  disabled = false,
  showServerSettings = false,
  onUseCloudAgent,
  useCloudAgentBusy = false,
  onLeave,
}: {
  disabled?: boolean;
  /** Only the steps before the server works (Connect computer, Meet Cindy): that
   * is where a half-built server needs a way to Settings > Delete (cindyz). */
  showServerSettings?: boolean;
  /**
   * The staging-only way out of "Connect computer" for the owner of a server that has no
   * onboarding agent: have Cindy run in the cloud instead (tygg, #raft-antiproton:f5f3e410).
   * The caller passes this only when the server says the entry applies
   * (`hostedCindyTestEntry`), so the link never exists outside staging.
   */
  onUseCloudAgent?: () => void;
  useCloudAgentBusy?: boolean;
  /** Told which way out was taken, before leaving (the setup funnel counts it). */
  onLeave?: (way: "switch_server" | "server_settings") => void;
}) {
  const { formatMessage } = useIntl();
  const clearCurrent = useServerStore((state) => state.clearCurrent);
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);

  const handleSwitchServer = useCallback(() => {
    onLeave?.("switch_server");
    clearCurrent();
    window.history.pushState({}, "", "/servers");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [clearCurrent, onLeave]);
  const handleOpenSettings = useCallback(() => {
    if (!serverSlug) return;
    onLeave?.("server_settings");
    window.history.pushState({}, "", `/s/${serverSlug}/settings/server`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [onLeave, serverSlug]);
  const settingsSlug = showServerSettings ? serverSlug : null;
  // On a phone these are what a finger must hit, which a TextLink can't be (raft-design
  // onboarding.md, "The footer on a phone"): one link is a phone sheet's footer link, an
  // outline Button; two or three are one row of equal-width ghost Buttons.
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  const shared = Boolean(onUseCloudAgent || settingsSlug);
  const form: EscapeLinkForm = !phone ? "link" : shared ? "row" : "alone";

  return (
    <div
      className={form === "row" ? "grid w-full auto-cols-fr grid-flow-col gap-2" : "flex items-center gap-4 text-footnote"}
      data-testid="setup-session-footer"
    >
      <EscapeLink
        form={form}
        onClick={handleSwitchServer}
        disabled={disabled}
        data-testid="setup-switch-server"
        // SWITCH_SERVER_THROUGH_ATTR (layerGuard.ts): while this link works, the Server menu may switch servers from
        // the step it sits in (host/hostCommands.ts). Not while the step is busy: its request would land after.
        data-switch-server-through={disabled ? undefined : ""}
      >
        {formatMessage({ id: "layout.onboarding.switchServer" })}
      </EscapeLink>
      {onUseCloudAgent ? (
        <EscapeLink
          form={form}
          onClick={onUseCloudAgent}
          disabled={disabled || useCloudAgentBusy}
          data-testid="setup-use-cloud-agent"
        >
          {formatMessage({ id: useCloudAgentBusy
            ? "onboarding.computerRuntime.useCloudAgentBusy"
            : "onboarding.computerRuntime.useCloudAgent" })}
        </EscapeLink>
      ) : null}
      {settingsSlug ? (
        <EscapeLink
          form={form}
          onClick={handleOpenSettings}
          disabled={disabled}
          data-testid="setup-server-settings"
        >
          {formatMessage({ id: "layout.onboarding.serverSettings" })}
        </EscapeLink>
      ) : null}
    </div>
  );
}
