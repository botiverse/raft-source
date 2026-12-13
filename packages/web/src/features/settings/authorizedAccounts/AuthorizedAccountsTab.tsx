import { Button, FormSection, ListRowGroup } from "@botiverse/raft-ui";
import { ListRowSkeleton } from "@botiverse/raft-ui/wip";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useIntl } from "react-intl";
import Banner from "../../../components/ui/Banner";
import { fetchMcpAccounts } from "../../../components/settings/mcpApps/mcpAccountsApi";
import type { McpAccountsView } from "../../../components/settings/mcpApps/mcpAppApi";
import { useServerStore } from "../../../store/serverStore";
import { AuthorizedAccountsSections } from "./AuthorizedAccountsSections";
import { useConnectedAccountsHead } from "./useConnectedAccountsHead";

/**
 * Settings › App authorizations' accounts (RFC 087, Q5): reads `GET /mcp/accounts` for the current
 * server and shows its parts (AuthorizedAccountsSections). AppAuthorizationsTab shows it only while
 * the Server flag `mcp_personal_accounts` is on and for a member who isn't a guest; should the answer still
 * say `personalAccounts: false` (the flag just went off), it says the accounts aren't on here.
 * A failed read is a Retry, never an empty page. While it reads: Connected accounts' own heading
 * and one placeholder row, about the size of the section it most often turns out to be (one
 * account, or its empty line), so the bottom of the page barely moves when it answers.
 */
export function AuthorizedAccountsTab() {
  const { formatMessage } = useIntl();
  const connectedHead = useConnectedAccountsHead();
  const serverId = useServerStore((s) => s.current?.id ?? null);
  // The last answer for a server: another server's (a switch) reads as loading.
  const [read, setRead] = useState<{ serverId: string | null; view: McpAccountsView | null; failed: boolean } | null>(null);
  const current = read && read.serverId === serverId ? read : null;
  const view = current?.view ?? null;
  const failed = current?.failed === true;
  // Every read belongs to a generation, bumped when the server changes (and on unmount): an answer
  // from an older generation (the previous server) is dropped. One read at a time per generation;
  // asks made while one is in flight share one more read after it, so a change made meanwhile shows.
  const serverIdRef = useRef(serverId);
  const generationRef = useRef(0);
  const inFlightRef = useRef<{ generation: number; promise: Promise<void>; again: Promise<void> | null } | null>(null);

  const readOnce = useCallback((generation: number): Promise<void> => {
    const readServerId = serverIdRef.current;
    const entry: { generation: number; promise: Promise<void>; again: Promise<void> | null } = { generation, promise: Promise.resolve(), again: null };
    entry.promise = fetchMcpAccounts()
      .then((next) => {
        if (generationRef.current === generation) setRead({ serverId: readServerId, view: next, failed: false });
      }, () => {
        // A failed re-read keeps the accounts on screen.
        if (generationRef.current !== generation) return;
        setRead((previous) => (previous && previous.serverId === readServerId && previous.view ? previous : { serverId: readServerId, view: null, failed: true }));
      })
      .finally(() => {
        if (inFlightRef.current === entry) inFlightRef.current = null;
      });
    inFlightRef.current = entry;
    return entry.promise;
  }, []);

  const load = useCallback((): Promise<void> => {
    const generation = generationRef.current;
    const inFlight = inFlightRef.current;
    if (inFlight && inFlight.generation === generation) {
      inFlight.again ??= inFlight.promise.then(() => (generationRef.current === generation ? load() : undefined));
      return inFlight.again;
    }
    return readOnce(generation);
  }, [readOnce]);

  useEffect(() => {
    serverIdRef.current = serverId;
    generationRef.current += 1;
    void readOnce(generationRef.current);
    return () => { generationRef.current += 1; };
  }, [readOnce, serverId]);

  const handleRetry = useCallback(() => {
    setRead(null);
    void load();
  }, [load]);

  if (failed && !view) {
    return (
      <Banner
        intent="warning"
        density="sm"
        live={false}
        data-testid="authorized-accounts-load-failed"
        actions={(
          <Button type="button" variant="outline" size="md" onClick={handleRetry}>
            <RefreshCw size={16} />
            {formatMessage({ id: "apps.retry" })}
          </Button>
        )}
      >
        {formatMessage({ id: "settings.authorizedAccounts.loadFailed" })}
      </Banner>
    );
  }
  if (!view) {
    return (
      <FormSection id="connected-accounts-loading" title={connectedHead.title} description={connectedHead.description}>
        <ListRowGroup aria-busy="true" data-testid="authorized-accounts-loading">
          <ListRowSkeleton variant="plain" leading description />
        </ListRowGroup>
      </FormSection>
    );
  }
  if (!view.personalAccounts) {
    return <p className="text-caption text-foreground-muted" data-testid="authorized-accounts-unavailable">{formatMessage({ id: "settings.authorizedAccounts.unavailable" })}</p>;
  }
  return <AuthorizedAccountsSections view={view} onReload={load} />;
}
