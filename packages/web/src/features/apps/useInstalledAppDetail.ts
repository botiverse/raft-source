import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { INSTALLED_APP_CARD_BUTTON_MODES, INSTALLED_APP_CARD_BUTTON_STATES, INSTALLED_APP_LINK_PREVIEW_CHOICES } from "@botiverse/raft-shared";
import type { InstalledAppDetailResponse } from "@botiverse/raft-shared";
import api from "../../api/client";
import type { InstalledAppAccess } from "./InstalledAppPrivacy";

const detailSchema = z.object({
  card_buttons: z.object({
    mode: z.enum(INSTALLED_APP_CARD_BUTTON_MODES),
    state: z.enum(INSTALLED_APP_CARD_BUTTON_STATES),
    in_force: z.boolean(),
    // A state this build doesn't know drops the row's state alone (it reads as having none), not the whole read.
  }).nullable().catch(null),
  // `additional_origins`: [] from a server that doesn't send them (#proj-apps:#159).
  link_previews: z.object({ origin: z.string(), additional_origins: z.array(z.string()).catch([]).default([]), your_choice: z.enum(INSTALLED_APP_LINK_PREVIEW_CHOICES) }).nullable().catch(null),
  can_see: z.object({ approved_scopes: z.array(z.string()), approved_groups: z.array(z.string()) }),
}) satisfies z.ZodType<InstalledAppDetailResponse>;

/**
 * An installed App's detail as anyone in the Server reads it (#wg-apps-ux:#43,
 * `GET /integrations/clients/:id/installed-detail`): its card buttons' state,
 * whether it has link previews (and the reader's answer), and what this Server
 * approved it to see (`access`, as the Privacy card reads it). The installed detail reads it for a member (`appId`;
 * null: not read), whose admins' reads (`/action-endpoint`,
 * `/install/app-notifications`) refuse them. Null until the answer is in, and
 * on any failure (a 404: not installed here any more): then the detail shows
 * none of it, as before.
 */
export function useInstalledAppDetail(appId: string | null): { detail: InstalledAppDetailResponse | null; access: InstalledAppAccess | null } {
  const [loaded, setLoaded] = useState<{ appId: string; detail: InstalledAppDetailResponse | null } | null>(null);
  useEffect(() => {
    if (!appId) return undefined;
    let live = true;
    void api.get(`/integrations/clients/${encodeURIComponent(appId)}/installed-detail`).then(
      ({ data }) => {
        const parsed = detailSchema.safeParse(data);
        if (live) setLoaded({ appId, detail: parsed.success ? parsed.data : null });
      },
      () => { if (live) setLoaded({ appId, detail: null }); },
    );
    return () => { live = false; };
  }, [appId]);
  const detail = appId && loaded?.appId === appId ? loaded.detail : null;
  // What this Server approved, as the Privacy card reads it (never a waiting update's).
  const access = useMemo<InstalledAppAccess | null>(() => (detail ? {
    approvedScopes: detail.can_see.approved_scopes,
    approvedGroups: detail.can_see.approved_groups,
    pendingGroups: null,
    pendingScopes: null,
  } : null), [detail]);
  return { detail, access };
}
