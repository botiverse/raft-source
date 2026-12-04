import { useEffect, useState } from "react";
import { isProPricing } from "@botiverse/raft-shared";
import type { ProPricing } from "@botiverse/raft-shared";
import api from "../../api/client";
import { billingPricing } from "../../store/billingInfo";
import type { BillingInfo } from "../../store/billingInfo";

/**
 * A server's Pro pricing (task #proj-commercial:#35), always as the server resolved
 * it: from its billing when this person can read it, else from GET /billing/pricing,
 * which every member can read (members can't read billing). Null until known, so a
 * price is never quoted from a guess. A server without that route predates per-person
 * pricing, so its answer is seat_v1.
 */
const PRICING_RETRY_MS = 1_500;

export function useServerProPricing(serverId: string | null | undefined, billing: BillingInfo | null | undefined): ProPricing | null {
  const [fetched, setFetched] = useState<{ serverId: string; pricing: ProPricing } | null>(null);
  const needsFetch = !billing && Boolean(serverId);
  useEffect(() => {
    if (!needsFetch || !serverId) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Another failure (a 500, offline) is asked once more; until an answer the offer stays unpriced.
    const ask = (triesLeft: number) => {
      api.get<{ pricing?: unknown }>("/billing/pricing", { headers: { "X-Server-Id": serverId } })
        .then(({ data }) => {
          if (live && isProPricing(data?.pricing)) setFetched({ serverId, pricing: data.pricing });
        })
        .catch((error: unknown) => {
          if (!live) return;
          // refusal-ok: status only: a 404 is an older server without the pricing route.
          if ((error as { response?: { status?: number } } | null)?.response?.status === 404) setFetched({ serverId, pricing: "seat_v1" });
          else if (triesLeft > 0) retry = setTimeout(() => ask(triesLeft - 1), PRICING_RETRY_MS);
        });
    };
    ask(1);
    return () => {
      live = false;
      if (retry) clearTimeout(retry);
    };
  }, [needsFetch, serverId]);
  if (billing) return billingPricing(billing);
  return fetched && fetched.serverId === serverId ? fetched.pricing : null;
}
