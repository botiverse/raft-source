/**
 * The Computer page's "Private network access" (#proj-apps:#169): the grants
 * in force on this server (usePrivateNetworkGrants), each App by name, the
 * address agents reach it at, its private address ranges and who allowed it,
 * under one sentence whether agents on this Computer may reach them: only
 * while its Owner is an owner or admin of the server (#proj-apps:#173; the
 * server's answer), else that this is what it needs (the Owner row is on this
 * page). A machine row belongs to one server, so the list is that server's
 * (v1). Read only: an owner or admin allows and removes a grant in the App's
 * settings.
 *
 * Shown for a Computer (`machine.isComputer`) only: a grant reaches agents
 * that run with a Computer's runner key, so a raw daemon's agents get none,
 * and cloud agents are never on this page. Nothing when there are none.
 */
import { FormSection, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle, Separator, Text, helperText } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";

import type { Machine } from "../../store/machineStore";
import { usePrivateNetworkGrants } from "./usePrivateNetworkGrants";

export function MachinePrivateNetworkSection({ machine, serverId }: { machine: Machine; serverId: string | null }) {
  const { formatMessage, formatDate, formatList } = useIntl();
  const { grants, appliesToComputer } = usePrivateNetworkGrants(machine.isComputer ? serverId : null, machine.id, machine.ownerUserId ?? null);
  if (grants.length === 0) return null;
  return (
    <>
      <FormSection
        className="px-(--surface-inset) py-4"
        title={formatMessage({ id: "machine.privateNetwork.title" })}
        description={helperText(formatMessage({ id: appliesToComputer ? "machine.privateNetwork.description" : "machine.privateNetwork.notApplied" }), { why: "audience", about: "private network access" })}
        data-testid="computer-private-network"
      >
        <ListRowGroup>
          {grants.map((grant) => {
            const date = formatDate(new Date(grant.updatedAt), { dateStyle: "medium" });
            return (
              <ListRow key={grant.appId} variant="plain" interactive={false} data-testid="computer-private-network-grant">
                <ListRowBody>
                  <ListRowTitle className="whitespace-normal">{grant.appName}</ListRowTitle>
                  <ListRowDescription wrap>
                    <Text.Mono size="meta" render={<span />} className="break-all">{grant.origin}</Text.Mono>
                  </ListRowDescription>
                  <ListRowDescription wrap>
                    {formatMessage({ id: "machine.privateNetwork.ranges" }, { ranges: formatList(grant.addressRanges, { type: "unit" }) })}
                  </ListRowDescription>
                  <ListRowDescription wrap>
                    {grant.updatedBy
                      ? formatMessage({ id: "settings.connectedApps.privateNetwork.allowedBy" }, { name: grant.updatedBy.name, date })
                      : formatMessage({ id: "settings.connectedApps.privateNetwork.allowedOn" }, { date })}
                  </ListRowDescription>
                </ListRowBody>
              </ListRow>
            );
          })}
        </ListRowGroup>
      </FormSection>
      <Separator />
    </>
  );
}
