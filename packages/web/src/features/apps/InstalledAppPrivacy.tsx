import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  ListRow,
  ListRowBody,
  ListRowGroup,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { Check, Minus } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { appPrivacyReadsLines, appPrivacySeesLines } from "./appPrivacyLines";
import type { AppPrivacyLine } from "./appPrivacyLines";
import { CONNECTED_APP_CATEGORY_LABEL_ID } from "./connected-apps/connectedAppCatalog";
import type { ConnectedAppCategory } from "./connected-apps/connectedAppTypes";
import { ConnectedAppUrlLink } from "./connected-apps/ConnectedAppUrlLink";
import { getProfileLinkLabel } from "./connected-apps/getDomainFromUrl";

/**
 * What the installed detail's Privacy card knows about the App's access
 * (the installation as GET …/install/app-notifications reads it): the login
 * scopes and data groups this Server approved and, while an update waits,
 * the groups it asks for. Null until read.
 */
export type InstalledAppAccess = {
  approvedScopes: readonly string[];
  approvedGroups: readonly string[];
  /** While an update waits for approval, the groups and login scopes it asks for (null: none waits). */
  pendingGroups: readonly string[] | null;
  pendingScopes: readonly string[] | null;
};

/** A ✓ or – mark leading a line (hand-rolled: raft-ui has no checklist). */
function Mark({ yes }: { yes: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`grid size-4.5 shrink-0 place-items-center rounded-full ${yes ? "bg-success-soft text-success-strong" : "bg-fill-muted text-foreground"}`}
    >
      {yes ? <Check size={11} strokeWidth={3} /> : <Minus size={11} strokeWidth={3} />}
    </span>
  );
}

function PrivacyLine({ yes, children, testId }: { yes: boolean; children: ReactNode; testId?: string }) {
  return (
    // What it can't see reads in ink too: its "Can't see" note is the quiet part. The mark is centred on the first
    // line; the text and its note wrap in their own column, so a note on a line of its own starts under the text.
    <li className="flex items-start gap-2 text-callout text-foreground" data-testid={testId} data-yes={yes ? "true" : "false"}>
      <span className="flex h-[1lh] shrink-0 items-center"><Mark yes={yes} /></span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2" data-testid={testId ? `${testId}-text` : undefined}>{children}</span>
    </li>
  );
}

function LineText({ line }: { line: AppPrivacyLine }) {
  const { formatMessage } = useIntl();
  return (
    <>
      <span>{formatMessage({ id: line.id }, line.name ? { name: line.name } : undefined)}</span>
      {line.note ? <Text.Sans size="small" variant="note">{formatMessage({ id: line.note })}</Text.Sans> : null}
      {line.awaitingApproval ? (
        <Badge appearance="soft" variant="warning">{formatMessage({ id: "apps.detail.privacy.awaitingApproval" })}</Badge>
      ) : null}
    </>
  );
}

/**
 * The lines of "What it can see in Raft" (the Privacy card's, and an add confirmation's): one ✓ line per login
 * scope, then Messages and Files (seen only through the account it posts as, `sender`), then, when `reads` is
 * given, what it reads with no one signed in. No data groups: the card says so (`readsNone: "say"`), a
 * confirmation leaves the part out (`"hide"`).
 */
export function AppAccessLines({ sees, reads, sender, readsNone = "say" }: {
  sees: readonly AppPrivacyLine[];
  /** Null: not shown (a member's view). */
  reads: readonly AppPrivacyLine[] | null;
  sender: { handle: string } | null;
  readsNone?: "say" | "hide";
}) {
  const { formatMessage } = useIntl();
  const cannotSee = formatMessage({ id: "apps.detail.privacy.cannotSee" });
  return (
    <>
      <ul className="stack-y-1">
        {sees.map((line) => (
          <PrivacyLine key={line.key} yes testId="connected-app-privacy-sees-line"><LineText line={line} /></PrivacyLine>
        ))}
        <PrivacyLine yes={Boolean(sender)} testId="connected-app-privacy-messages">
          <span>{formatMessage({ id: "apps.detail.privacy.messages" })}</span>
          <Text.Sans size="small" variant="note">
            {sender ? formatMessage({ id: "apps.detail.privacy.messages.viaSender" }, { handle: sender.handle }) : cannotSee}
          </Text.Sans>
        </PrivacyLine>
        <PrivacyLine yes={Boolean(sender)} testId="connected-app-privacy-files">
          <span>{formatMessage({ id: "apps.detail.privacy.files" })}</span>
          <Text.Sans size="small" variant="note">
            {sender ? formatMessage({ id: "apps.detail.privacy.files.viaSender" }, { handle: sender.handle }) : cannotSee}
          </Text.Sans>
        </PrivacyLine>
      </ul>
      {!reads ? null : reads.length > 0 ? (
        <>
          {/* A group of its own: a step of space above it, so it doesn't read as the last line's note. */}
          <Text.Sans size="small" variant="note" render={<p />} className="pt-2" data-testid="connected-app-privacy-reads-title">{formatMessage({ id: "apps.detail.privacy.reads.title" })}</Text.Sans>
          <ul className="stack-y-1">
            {reads.map((line) => (
              <PrivacyLine key={line.key} yes testId="connected-app-privacy-reads-line"><LineText line={line} /></PrivacyLine>
            ))}
          </ul>
        </>
      ) : readsNone === "hide" ? null : (
        <Text.Sans size="small" variant="note" render={<p />} className="pt-2" data-testid="connected-app-privacy-reads-none">
          {formatMessage({ id: "apps.detail.privacy.reads.none" })}
        </Text.Sans>
      )}
    </>
  );
}

/**
 * What adding a Raft App approves, in an add confirmation (Discover's and a chat card's, #wg-apps-ux:#29): under
 * "What it can see in Raft", the lines of exactly the login scopes and data groups the add sends (the caller's
 * set, unfiltered: a scope or group this build has no line for shows by its raw name), with no data groups left out.
 * Messages and Files say what its bot reads while "Also add @bot" is checked (`sender`), else "Can't see".
 */
export function AppAddApproves({ scopes, groups, sender = null }: {
  scopes: readonly string[];
  groups: readonly string[];
  /** The bot the add brings in ("Also add @bot" checked); null: none joins with the add. */
  sender?: { handle: string } | null;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="stack-y-2" data-testid="app-add-approves">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.privacy.sees.title" })}</h3>
      <AppAccessLines sees={appPrivacySeesLines(scopes)} reads={appPrivacyReadsLines(groups)} sender={sender} readsNone="hide" />
    </section>
  );
}

/**
 * "Privacy and permissions" on an installed App's detail (App detail v6), in
 * place of the old "Raft sign-in" and "App permissions" sections. Two cards,
 * side by side once the panel is wide enough (expanded), else stacked:
 *
 * - "What it can see in Raft", for owners and admins, and for a member from
 *   what this Server approved (`accessForEveryone`: the installed detail's
 *   `can_see`, #wg-apps-ux:#43; the same lines, its data groups included): one ✓ line per
 *   login scope this Server approved (and those an update waiting in Approve
 *   update adds, marked), then "Messages" and "Files": no login scope reads
 *   them, so "Can't see", unless the App posts as an account here (its Bot
 *   row added, or offered and not yet decided): that account reads the
 *   channels it is invited to and what is sent to it, so the two lines say
 *   that instead (`sender`). Then what it reads with no one signed in, one
 *   line per approved data group, and those an update adds, marked.
 *   `access` is null until the installation is read: the card waits for it.
 * - "What it keeps itself", for everyone: the App's own statement
 *   (`dataAccessSummary`, the publisher's words), or that it gave none, then
 *   a link to its privacy policy when it declared one (`privacyPolicyUrl`).
 */
export function InstalledAppPrivacy({
  canManage,
  access,
  developer,
  dataAccessSummary,
  privacyPolicyUrl = null,
  sender,
  scopesForEveryone = false,
  accessForEveryone = false,
  description,
  extra,
}: {
  canManage: boolean;
  access: InstalledAppAccess | null;
  developer: string;
  dataAccessSummary: string | null;
  /** The App's privacy policy (https), linked under what it keeps; null when it declared none. */
  privacyPolicyUrl?: string | null;
  /** The account the App posts as here, while it is added or offered (not declined or removed): its handle. */
  sender?: { handle: string } | null;
  /**
   * A Marketplace App's details before it is added (Discover, #wg-apps-ux:#24): "What it can see in Raft" is drawn
   * for everyone, its login lines from what the App declares; what it reads with no one signed in stays the managers'.
   */
  scopesForEveryone?: boolean;
  /**
   * `access` is what this Server approved, readable by anyone (an installed App's `can_see`, a member's read): "What
   * it can see in Raft" is drawn for them whole, what it reads with no one signed in included.
   */
  accessForEveryone?: boolean;
  /** A line under the heading (before it is added: that adding approves what the cards list). */
  description?: ReactNode;
  /** One more card, the grid's whole width, after the two (before it is added: its agent text). */
  extra?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const seesTitleId = useId();
  const keepsTitleId = useId();
  const sees = access ? appPrivacySeesLines(access.approvedScopes, access.pendingScopes ? { requestedScopes: access.pendingScopes } : null) : null;
  const reads = access ? appPrivacyReadsLines(access.approvedGroups, access.pendingGroups ? { requestedGroups: access.pendingGroups } : null) : null;
  return (
    <section aria-labelledby={titleId} className="@container stack-y-3" data-testid="connected-app-privacy">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.privacy.title" })}</h3>
      {description}
      <div className="grid gap-3 @xl:grid-cols-2">
        {(canManage || scopesForEveryone || accessForEveryone) && sees && reads ? (
          <Card aria-labelledby={seesTitleId} render={<section />} data-testid="connected-app-privacy-sees">
            <CardHeader>
              <CardTitle id={seesTitleId}>{formatMessage({ id: "apps.detail.privacy.sees.title" })}</CardTitle>
              <CardDescription>{helperText(formatMessage({ id: "apps.detail.privacy.sees.checkedBy" }), { why: "audience", about: "app access" })}</CardDescription>
            </CardHeader>
            <CardContent className="stack-y-2">
              <AppAccessLines sees={sees} reads={canManage || accessForEveryone ? reads : null} sender={sender ?? null} />
            </CardContent>
          </Card>
        ) : null}
        <Card aria-labelledby={keepsTitleId} render={<section />} data-testid="connected-app-privacy-keeps">
          <CardHeader>
            <CardTitle id={keepsTitleId}>{formatMessage({ id: "apps.detail.privacy.keeps.title" })}</CardTitle>
            <CardDescription>{helperText(formatMessage({ id: "apps.detail.privacy.keeps.statedBy" }, { developer }), { why: "audience", about: "app data" })}</CardDescription>
          </CardHeader>
          <CardContent className="stack-y-2">
            {dataAccessSummary ? (
              // Its lines as the developer wrote them (the editor keeps them, #17622).
              <p className="whitespace-pre-line break-words text-callout text-foreground" data-testid="connected-app-privacy-keeps-text">{dataAccessSummary}</p>
            ) : (
              <Text.Sans size="small" variant="muted" render={<p />} data-testid="connected-app-privacy-keeps-none">
                {helperText(formatMessage({ id: "apps.detail.privacy.keeps.none" }), { why: "audience", about: "app data" })}
              </Text.Sans>
            )}
            {privacyPolicyUrl ? (
              <p>
                <ConnectedAppUrlLink url={privacyPolicyUrl} label={formatMessage({ id: "apps.detail.privacyPolicy" })} variant="text" testId="connected-app-privacy-policy-link" />
              </p>
            ) : null}
          </CardContent>
        </Card>
        {extra ? <div className="@xl:col-span-2">{extra}</div> : null}
      </div>
    </section>
  );
}

/**
 * The last cell of the facts grid takes what its row has left, so no row ends in empty cells: two columns in a
 * narrow panel, three in a wide one (its container's width).
 */
function lastCellSpan(count: number): string {
  const narrow = count % 2 === 1 ? "col-span-2" : "";
  const wide = count % 3 === 1 ? "@xl:col-span-3" : count % 3 === 2 ? "@xl:col-span-2" : "@xl:col-span-1";
  return `${narrow} ${wide}`;
}

/**
 * "Basic information" on an installed App's detail (App detail v6): only the
 * facts the App's record has: who made it, its website, its privacy policy
 * and where to get help (each a link, shown only when the App declared it),
 * its category, where it is shared (an App built here for this Server only)
 * and when it last changed. Two columns in the panel, three once
 * it is wide; the last cell spans what its row has left.
 */
export function InstalledAppInformation({
  developer,
  homepageUrl,
  homepageDomain,
  privacyPolicyUrl = null,
  supportUrl = null,
  category,
  updatedAt,
  headShowsMaker = false,
  sharing = null,
}: {
  developer: string;
  homepageUrl: string | null;
  homepageDomain: string | null;
  /** https; null when the App declared none. */
  privacyPolicyUrl?: string | null;
  /** https or a mailto: address; null when the App declared none. */
  supportUrl?: string | null;
  category: ConnectedAppCategory;
  updatedAt: string | null;
  /** The detail's head already says who makes it and links its website (an MCP App's): they aren't repeated here. */
  headShowsMaker?: boolean;
  /** Where it is shared, for an App built here whose reach is known ("Only this server"); null: no such fact. */
  sharing?: string | null;
}) {
  const { formatMessage, formatDate } = useIntl();
  const titleId = useId();
  const updated = updatedAt && !Number.isNaN(Date.parse(updatedAt))
    ? formatDate(updatedAt, { year: "numeric", month: "long", day: "numeric" })
    : null;
  const privacyPolicyLabel = getProfileLinkLabel(privacyPolicyUrl);
  const supportLabel = getProfileLinkLabel(supportUrl);
  const items: { key: string; term: string; value: ReactNode }[] = [
    ...(headShowsMaker ? [] : [{ key: "developer", term: formatMessage({ id: "apps.detail.developer" }), value: developer }]),
    ...(homepageUrl && homepageDomain && !headShowsMaker ? [{ key: "website", term: formatMessage({ id: "apps.detail.website" }), value: homepageDomain }] : []),
    ...(privacyPolicyUrl && privacyPolicyLabel ? [{
      key: "privacy-policy",
      term: formatMessage({ id: "apps.detail.privacyPolicy" }),
      value: <ConnectedAppUrlLink url={privacyPolicyUrl} label={privacyPolicyLabel} />,
    }] : []),
    ...(supportUrl && supportLabel ? [{
      key: "support",
      term: formatMessage({ id: "apps.detail.support" }),
      value: <ConnectedAppUrlLink url={supportUrl} label={supportLabel} />,
    }] : []),
    { key: "category", term: formatMessage({ id: "apps.detail.category" }), value: formatMessage({ id: CONNECTED_APP_CATEGORY_LABEL_ID[category] ?? "settings.connectedApps.categoryOther" }) },
    ...(sharing ? [{ key: "sharing", term: formatMessage({ id: "apps.detail.sharing" }), value: sharing }] : []),
    ...(updated ? [{ key: "updated", term: formatMessage({ id: "apps.detail.updated" }), value: updated }] : []),
  ];
  return (
    <section aria-labelledby={titleId} className="@container stack-y-3" data-testid="connected-app-information">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.basicInfo" })}</h3>
      <Card>
        {/* Hairlines between the cells: each draws its end and bottom edge, and the card clips the outer ones. */}
        <DescriptionList className="-me-px -mb-px grid grid-cols-2 gap-0 @xl:grid-cols-3">
          {items.map((item, index) => (
            <DescriptionItem key={item.key} className={`min-w-0 border-e border-b border-line-hairline px-3.5 py-2.5 ${index === items.length - 1 ? lastCellSpan(items.length) : ""}`} data-testid={`connected-app-information-${item.key}`}>
              <DescriptionTerm>{item.term}</DescriptionTerm>
              <DescriptionDetails className="truncate" title={typeof item.value === "string" ? item.value : undefined}>{item.value}</DescriptionDetails>
            </DescriptionItem>
          ))}
        </DescriptionList>
      </Card>
    </section>
  );
}

/**
 * The installed App's intro (App detail v6): a heading and its text, as the
 * sections under it (no card around it), and beside it once the panel is
 * wide (under it in the panel) "Try it". Nothing when it has neither.
 */
/** An App that gave no example requests. */
const NO_EXAMPLES: readonly string[] = [];

export function InstalledAppIntro({ description, examples = NO_EXAMPLES }: { description: string | null; examples?: readonly string[] }) {
  const { formatMessage } = useIntl();
  if (!description && examples.length === 0) return null;
  return (
    <div className="@container">
      <div className={`grid gap-6 ${description && examples.length > 0 ? "@xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : ""}`.trim()}>
        {description ? (
          <section aria-labelledby="connected-app-installed-about-title" className="stack-y-2">
            <h3 id="connected-app-installed-about-title" className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.intro" })}</h3>
            <p className="break-words text-callout text-foreground" data-testid="connected-app-installed-about">{description}</p>
          </section>
        ) : null}
        <InstalledAppExamples examples={examples} />
      </div>
    </div>
  );
}

/**
 * "Try it": the App's own example requests (up to 3, one line each), one
 * row each. Nothing at all when it gave none. The words are the developer's,
 * shown as written (a Marketplace App's through the inert renderer, as its
 * other text).
 */
function InstalledAppExamples({ examples }: { examples: readonly string[] }) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  if (examples.length === 0) return null;
  return (
    <section aria-labelledby={titleId} className="stack-y-2" data-testid="connected-app-examples">
      <h3 id={titleId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "apps.detail.examples.title" })}</h3>
      <ListRowGroup render={<ul />}>
        {examples.map((example, index) => (
          <ListRow key={index} variant="plain" interactive={false} render={<li />} data-testid="connected-app-example">
            <ListRowBody>
              <span className="break-words text-callout text-foreground">{example}</span>
            </ListRowBody>
          </ListRow>
        ))}
      </ListRowGroup>
    </section>
  );
}
