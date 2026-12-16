import { useEffect, useState } from "react";
import { z } from "zod";
import api from "../../api/client";

/** One private-network grant in force on this Server (#proj-apps:#169), as GET /integrations/private-network-grants lists it. */
export type PrivateNetworkGrantInForce = {
  appId: string;
  appName: string;
  origin: string;
  addressRanges: string[];
  updatedAt: string;
  updatedBy: { id: string; name: string } | null;
};

/** The grants in force, and whether they reach agents on the Computer asked about (its Owner is an owner or admin of the Server now; the server's answer). */
export type ComputerPrivateNetworkGrants = { grants: PrivateNetworkGrantInForce[]; appliesToComputer: boolean };

const NONE: ComputerPrivateNetworkGrants = { grants: [], appliesToComputer: false };

const grantsSchema = z.object({
  appliesToComputer: z.boolean(),
  grants: z.array(z.object({
    app: z.object({ id: z.string(), name: z.string() }),
    origin: z.string(),
    addressRanges: z.array(z.string()),
    updatedAt: z.string(),
    updatedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  })),
});

/** The route's answer; no grants for one this client can't read. */
export function readPrivateNetworkGrants(data: unknown): ComputerPrivateNetworkGrants {
  const parsed = grantsSchema.safeParse(data);
  if (!parsed.success) return NONE;
  return {
    appliesToComputer: parsed.data.appliesToComputer,
    grants: parsed.data.grants.map(({ app, ...grant }) => ({ appId: app.id, appName: app.name, ...grant })),
  };
}

/**
 * The private-network grants in force on the current Server (`serverId`; null:
 * none read), for the Computer page: which of its own Apps agents may reach at
 * a private address, and whether that covers this Computer (`machineId`).
 * Anyone who can see the Server's Computers gets the list (a guest a 403); on
 * any failure, or before the answer, it is empty, so nothing shows. Read once
 * per Server and Computer page opened, and again when the Computer's Owner
 * changes (`ownerUserId`), which decides whether they reach it; an owner or
 * admin changes grants on the App's settings.
 */
export function usePrivateNetworkGrants(serverId: string | null, machineId: string, ownerUserId: string | null): ComputerPrivateNetworkGrants {
  const [loaded, setLoaded] = useState<{ key: string; answer: ComputerPrivateNetworkGrants } | null>(null);
  const key = serverId ? `${serverId}:${machineId}:${ownerUserId ?? ""}` : null;
  useEffect(() => {
    if (!key) return;
    let live = true;
    api.get("/integrations/private-network-grants", { params: { machineId } })
      .then(({ data }) => { if (live) setLoaded({ key, answer: readPrivateNetworkGrants(data) }); })
      .catch(() => { if (live) setLoaded({ key, answer: NONE }); });
    return () => { live = false; };
  }, [key, machineId]);
  return key !== null && loaded?.key === key ? loaded.answer : NONE;
}
