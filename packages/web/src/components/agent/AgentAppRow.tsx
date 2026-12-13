import { Badge, ListRow } from "@botiverse/raft-ui";
import type { ReactNode } from "react";
import { ConnectedAppLogo } from "../settings/ConnectedAppLogo";
import { AgentViewServiceLink } from "./AgentViewServiceLink";

/** One row of the group (agentAppRowLayout's columns): a subgrid on a wide container. */
const ROW_CLASS = "items-start @lg/agent-apps:col-span-full @lg/agent-apps:grid @lg/agent-apps:grid-cols-subgrid";
/** The row's cells: the group's columns on a wide container; on a narrow one the App with its actions, the account under them. */
const GRID_CLASS = "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 @lg/agent-apps:col-span-full @lg/agent-apps:grid-cols-subgrid";

/** A state of the account worth a word beside it (sign-in expired, needs sign-in, ...); a working one has none. */
export interface AgentAppRowAttention {
  label: string;
  variant: "warning" | "muted";
}

/**
 * One App on an Agent's Apps tab (v33 D2 agent-penny, accounts-14), whatever backs it (an ordinary App's grants or an MCP
 * App): which App, the account it uses for this Agent ("Team account", "Bob's account", "Signs in as itself") with one
 * line under it and a badge when that account needs attention, then the row's actions (Change account, Revoke). No
 * description, dates, how access was granted or raw permissions: the row says which account, nothing else.
 */
export function AgentAppRow({
  testId,
  state,
  name,
  logoUrl,
  logoSeed,
  homepageUrl = null,
  account,
  accountLine,
  attention,
  actions,
}: {
  testId?: string;
  state?: string;
  name: string;
  logoUrl: string | null;
  logoSeed: string;
  /** The App's homepage: its name links there (in Raft Desktop beside a conversation, as the App's tab). */
  homepageUrl?: string | null;
  /** Which account it uses, as a title. */
  account: string;
  /** One line under it: the account's label and who gave it, or what it never does. */
  accountLine?: ReactNode;
  attention?: AgentAppRowAttention | null;
  actions?: ReactNode;
}) {
  return (
    <ListRow variant="plain" interactive={false} className={ROW_CLASS} data-testid={testId} data-state={state}>
      <div className={GRID_CLASS}>
        <div className="flex min-w-0 items-center gap-2.5">
          <ConnectedAppLogo name={name} logoUrl={logoUrl} seed={logoSeed} size="xs" />
          {homepageUrl ? (
            <span className="min-w-0 break-words" data-testid="agent-app-name"><AgentViewServiceLink href={homepageUrl} label={name} /></span>
          ) : (
            <span className="min-w-0 break-words text-callout text-foreground" data-testid="agent-app-name">{name}</span>
          )}
        </div>
        <div className="col-span-2 row-start-2 min-w-0 @lg/agent-apps:col-span-1 @lg/agent-apps:col-start-2 @lg/agent-apps:row-start-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="break-words text-subhead font-semibold text-foreground" data-testid="agent-app-account">{account}</span>
            {attention ? (
              <Badge appearance="soft" variant={attention.variant} data-testid="agent-app-attention">{attention.label}</Badge>
            ) : null}
          </div>
          {accountLine ? <div className="break-words text-caption text-foreground-hint" data-testid="agent-app-account-line">{accountLine}</div> : null}
        </div>
        {actions ? (
          <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1 @lg/agent-apps:col-start-3">{actions}</div>
        ) : null}
      </div>
    </ListRow>
  );
}
