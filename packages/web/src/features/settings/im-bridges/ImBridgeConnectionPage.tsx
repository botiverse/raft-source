import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { useLocation } from "react-router-dom";
import { Check } from "lucide-react";
import {
  Button,
  Card,
  Checkbox,
  ListRow,
  ListRowBody,
  ListRowGroup,
  ListRowSubtitle,
  ListRowTitle,
  Spinner,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import type { ImBridgeConnectionSummary, ImBridgeProviderEntry, ImBridgeProviderId } from "@botiverse/raft-shared";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import { imBridgeCapabilityRows, imBridgeProviderDefinition } from "./imBridgeProviderDefinitions";
import type { ImBridgeDirectionFact } from "./imBridgeProviderDefinitions";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";
import { imBridgeRefusalCode } from "./imBridgesApi";
import { IM_BRIDGE_CONNECTION_SECTION_ANCHORS } from "./imBridgeLinkDisplay";
import type { ImBridgesClient } from "./imBridgesApi";
import { useStatementLine } from "./useStatementLine";
import { useImBridgesOverview } from "./useImBridgesOverview";

// A connection's page (v3 design §2: a settings sub-page, "IM bridges › <account>").
// Its sections are fixed and a provider fills them: the head, the provider's own connection section (today's Slack
// wizard or Feishu card, moved here unchanged: setup steps, status, credentials, deliveries, disconnect), Feishu's
// "Read all messages in associated group chat" statement (once per connection, slock#18630), and What syncs (the
// API's capabilities plus the web's three rows).

export function ImBridgeConnectionPage({
  provider,
  client,
  connectionSection,
}: {
  provider: ImBridgeProviderId;
  client: ImBridgesClient;
  /**
   * The provider's own section (the Slack wizard, the Feishu card), drawn by the caller. It calls `onShownChange`
   * whenever the connection it shows changes, with that connection, so the rest of this page reads again and the
   * statement is made for exactly the connection the person sees (peng 18656).
   */
  connectionSection: (onShownChange: ImBridgeShownChange, healthReason: string | null) => ReactNode;
}) {
  const { formatMessage } = useIntl();
  const { state, refreshing, stale, reload } = useImBridgesOverview(client);
  // The connection the provider's own section shows: set up, reconnected or replaced there, this page reads again,
  // and the statement starts over for that connection (its consent and the registration/epoch it is for).
  const [shown, setShown] = useState<{ key: string; connection: ShownConnection | null } | null>(null);
  const onShownChange = useCallback<ImBridgeShownChange>((key, connection) => {
    setShown({ key, connection });
    void reload();
  }, [reload]);
  // Drawn afresh to read the connection again: a statement refused because the connection changed. The refused
  // connection can't be confirmed again, even if the card can't be read (peng).
  const [sectionRead, setSectionRead] = useState(0);
  const [statementChanged, setStatementChanged] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const shownKey = shown?.key ?? null;
  const connectionChanged = useCallback(() => {
    setStatementChanged(true);
    setRejected(shownKey);
    setSectionRead((count) => count + 1);
  }, [shownKey]);
  const clearChanged = useCallback(() => setStatementChanged(false), []);
  const definition = imBridgeProviderDefinition(provider);
  const providerName = formatMessage({ id: definition.nameId });
  const entry = state.kind === "ready" ? state.overview.providers.find((candidate) => candidate.id === provider) ?? null : null;
  // Feishu's name, statement and health are shown only from a read of the very connection the card shows (the
  // overview names its registration and epoch): another one's, read before or after, never is (peng 18656).
  const matched = provider !== "feishu" || (shown !== null && sameConnection(shown.connection, entry?.connection ?? null));
  const connection = matched ? entry?.connection ?? null : null;
  // Couldn't check: the read failed or couldn't read Feishu (HTTP 200 with `error`), or, read since, it is about
  // another connection than the card's. Try again reads both again when they disagree, else this page only.
  const unchecked = provider === "feishu" && state.kind !== "loading" && !refreshing && shown !== null
    && (stale || state.kind === "failed" || Boolean(entry?.error) || !matched);
  const disagree = !stale && state.kind === "ready" && !entry?.error && !matched;
  const checkAgain = useCallback(() => {
    if (disagree) setSectionRead((count) => count + 1);
    else void reload();
  }, [disagree, reload]);

  return (
    <div className="stack-y-6" data-testid={`im-bridge-connection-page-${provider}`}>
      <ListRowGroup>
        <ListRow variant="plain" interactive={false}>
          <ImBridgeProviderIcon provider={provider} size="md" />
          <ListRowBody>
            <ListRowTitle>{connection?.accountName ?? providerName}</ListRowTitle>
            <ListRowSubtitle>{providerName}</ListRowSubtitle>
          </ListRowBody>
        </ListRow>
      </ListRowGroup>

      {/* The overview's health reason too: a problem it knows stays said when the section's own details can't be read. */}
      <Fragment key={sectionRead}>{connectionSection(onShownChange, connection?.health.reason ?? null)}</Fragment>

      {unchecked && (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          actions={<Button variant="default" size="sm" onClick={checkAgain}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
          data-testid="im-bridge-connection-unchecked"
        >
          {helperText(formatMessage({ id: "settings.imBridges.notice.unchecked" }, { provider: providerName }), { why: "recovery", about: "IM bridges" })}
        </Banner>
      )}
      {provider === "feishu" && entry && connection && (
        <FeishuGroupMsgStatementSection
          key={shown?.key ?? "none"}
          entry={entry}
          client={client}
          shownConnection={shown && shown.key !== rejected ? shown.connection : null}
          changed={statementChanged}
          onConfirming={clearChanged}
          onConnectionChanged={connectionChanged}
          onStated={reload}
        />
      )}

      {state.kind === "loading" && (
        <div aria-busy="true" className="flex min-h-20 items-center justify-center">
          <Spinner size="md" aria-label={formatMessage({ id: "common.loading" })} />
        </div>
      )}
      {entry && <WhatSyncs entry={entry} />}
    </div>
  );
}

function DirectionCell({ fact }: { fact: ImBridgeDirectionFact }) {
  const { formatMessage } = useIntl();
  if (fact === null) return <TableCell aria-label={formatMessage({ id: "settings.imBridges.syncs.notApplicable" })}>—</TableCell>;
  if (fact) {
    return (
      <TableCell>
        <span className="inline-flex items-center gap-1">
          <Check className="size-4 shrink-0" aria-hidden />
          {formatMessage({ id: "settings.imBridges.syncs.yes" })}
        </span>
      </TableCell>
    );
  }
  return <TableCell>{formatMessage({ id: "settings.imBridges.syncs.no" })}</TableCell>;
}

/** What syncs, both directions (v3 §2.1): ✓ syncs, "Doesn't sync", "—" for a direction that doesn't apply. */
function WhatSyncs({ entry }: { entry: ImBridgeProviderEntry }) {
  const { formatMessage } = useIntl();
  const definition = imBridgeProviderDefinition(entry.id);
  const providerName = formatMessage({ id: definition.nameId });
  const rows = imBridgeCapabilityRows(definition, entry.capabilities);
  return (
    <section aria-labelledby="im-bridge-what-syncs" data-testid="im-bridge-what-syncs">
      <SectionHeader className="mb-3" label={<span id="im-bridge-what-syncs">{formatMessage({ id: "settings.imBridges.syncs.title" })}</span>} />
      <Table>
        <TableCaption>{formatMessage({ id: "settings.imBridges.syncs.legend" })}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col"><span className="sr-only">{formatMessage({ id: "settings.imBridges.syncs.what" })}</span></TableHead>
            <TableHead scope="col">{formatMessage({ id: "settings.imBridges.syncs.toIm" }, { provider: providerName })}</TableHead>
            <TableHead scope="col">{formatMessage({ id: "settings.imBridges.syncs.fromIm" }, { provider: providerName })}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key} data-testid={`im-bridge-syncs-${row.key}`}>
              <TableHead scope="row">{formatMessage({ id: row.labelId })}</TableHead>
              <DirectionCell fact={row.toIm} />
              <DirectionCell fact={row.fromIm} />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/**
 * Feishu's "Read all messages in associated group chat" (`im:message.group_msg`) statement, made once per connection
 * by an owner or admin (Tenny bcc9e2f2; v3 §2.3): no Feishu API shows the approval, so a person states it. Linking a
 * channel from its settings enables with it; without one the server refuses the link
 * (`feishu_group_msg_statement_required`, v3 §1.6 group 2, which opens this page).
 */
const STATEMENT_SHORT = { short: true };

/** The connection a provider's section shows (Feishu's registration and epoch, as the server checks them). */
export type ShownConnection = { registrationId: string; connectionEpoch: number };
export type ImBridgeShownChange = (key: string, connection: ShownConnection | null) => void;

/** The overview's summary is of this connection: the same registration and epoch, or neither connected. */
function sameConnection(shown: ShownConnection | null, read: ImBridgeConnectionSummary | null): boolean {
  if (!shown || !read) return !shown && !read;
  return read.registrationId === shown.registrationId && read.connectionEpoch === shown.connectionEpoch;
}

function FeishuGroupMsgStatementSection({
  entry,
  client,
  shownConnection,
  changed,
  onConfirming,
  onConnectionChanged,
  onStated,
}: {
  entry: ImBridgeProviderEntry;
  client: ImBridgesClient;
  /** The connection the Feishu card above shows: the statement is made for it and no other (peng 18656). */
  shownConnection: ShownConnection | null;
  /** The last Confirm was refused because the connection changed (the card is reading it again). */
  changed: boolean;
  onConfirming: () => void;
  onConnectionChanged: () => void;
  /** Reads the page again (a failed read is the page's to say). */
  onStated: () => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  const statementLine = useStatementLine(STATEMENT_SHORT);
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"failed" | null>(null);
  // A Confirm the server took: shown at once, so the form never offers itself again, even if the read after it fails.
  // A read after it that fails is said once, by the page (its Try again clears it with the read).
  const [stated, setStated] = useState<{ byUserId: string; at: string } | null>(null);
  const statement = entry.connection?.groupMsgStatement ?? stated;
  // Opened at this section (Confirm access, from a channel's dialog in channel settings or Settings › IM bridges):
  // once it is drawn, scroll to it and focus its title (Kirby, peng #87).
  const { hash, key } = useLocation();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (hash !== `#${IM_BRIDGE_CONNECTION_SECTION_ANCHORS.groupMsgStatement}` || !title.current) return;
    title.current.scrollIntoView?.({ block: "start" });
    title.current.focus({ preventScroll: true });
  }, [hash, key]);

  const approve = useCallback((checked: boolean) => setApproved(checked), []);
  const confirm = useCallback(async () => {
    if (!shownConnection) return;
    setBusy(true);
    setError(null);
    onConfirming();
    try {
      setStated(await client.stateFeishuGroupMsgApproval(shownConnection));
      await onStated();
    } catch (cause) {
      // The connection changed since the card read it (reconnected, replaced): the card reads it again, and consent
      // starts over for the connection it then shows (this section is drawn afresh for it).
      if (imBridgeRefusalCode(cause) === "feishu_state_changed") {
        setApproved(false);
        onConnectionChanged();
      } else {
        setError("failed");
      }
      await onStated();
    } finally {
      setBusy(false);
    }
  }, [client, onConfirming, onConnectionChanged, onStated, shownConnection]);

  const consequence = (
    <Text.Sans variant="muted" size="small" className="block">
      {helperText(formatMessage({ id: statement ? "settings.imBridges.statement.without" : "settings.imBridges.statement.withoutYours" }), { why: "consequence", about: "Feishu group messages" })}
    </Text.Sans>
  );
  // A card like the Feishu card above it, its title in the same style (Kirby): what to do, the two steps, what
  // happens without it, then the checkbox and Confirm, so the consequence is read before anything is confirmed.
  return (
    <Card render={<section />} className="stack-y-4 p-4" aria-labelledby="im-bridge-feishu-statement" data-testid="im-bridge-feishu-statement">
      <h3 ref={title} id={IM_BRIDGE_CONNECTION_SECTION_ANCHORS.groupMsgStatement} tabIndex={-1} className="text-headline text-foreground">{formatMessage({ id: "settings.imBridges.statement.title" })}</h3>
      <div className="stack-y-3">
      {statement ? (
        <>
          <Text.Sans className="block" data-testid="im-bridge-feishu-statement-made">{statementLine(statement)}</Text.Sans>
          {consequence}
        </>
      ) : entry.canManage ? (
        <>
          <Text.Sans className="block">{formatMessage({ id: "settings.imBridges.statement.step" })}</Text.Sans>
          <ol className="stack-y-1 list-decimal ps-5 text-sm/5 text-foreground">
            <li>{formatMessage({ id: "settings.imBridges.statement.publish" })}</li>
            <li>{formatMessage({ id: "settings.imBridges.statement.approve" })}</li>
          </ol>
          {consequence}
          <label className="flex items-start gap-2 text-callout font-semibold text-foreground">
            <Checkbox checked={approved} disabled={busy} onCheckedChange={approve} className="shrink-0" data-testid="im-bridge-feishu-statement-approved" />
            <span className="min-w-0">{formatMessage({ id: "settings.imBridges.statement.checkbox" })}</span>
          </label>
          <div>
            <Button
              variant="accent"
              size="md"
              disabled={!approved || !shownConnection}
              loading={busy}
              loadingLabel={formatMessage({ id: "settings.imBridges.statement.confirming" })}
              onClick={confirm}
              data-testid="im-bridge-feishu-statement-confirm"
            >
              {formatMessage({ id: "settings.imBridges.statement.confirm" })}
            </Button>
          </div>
        </>
      ) : (
        <>
          <Text.Sans className="block">{formatMessage({ id: "settings.imBridges.statement.notYet" })}</Text.Sans>
          {consequence}
        </>
      )}
      {(error || changed) && (
        <Banner intent="warning" density="sm" withIcon data-testid="im-bridge-feishu-statement-error">
          {helperText(formatMessage({ id: changed ? "settings.imBridges.statement.changed" : "settings.imBridges.notice.failed" }), { why: "recovery", about: "the Feishu permission statement" })}
        </Banner>
      )}
      </div>
    </Card>
  );
}
