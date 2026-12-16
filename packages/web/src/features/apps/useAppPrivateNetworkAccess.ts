import { useCallback, useEffect, useState } from "react";
import api from "../../api/client";
import { withSecondFactorStepUp } from "../../components/settings/secondFactorStepUp";
import { getApiErrorResponse, refusalSentenceOf } from "../../utils/apiErrorResponse";
import { appPrivateNetworkCanAllow, readAppPrivateNetworkAccess } from "./appPrivateNetworkAccess";
import type { AppPrivateNetworkAccess } from "./appPrivateNetworkAccess";

/**
 * What an allow came to:
 * - `allowed`: set as shown (the section shows the answer);
 * - `origin_changed`: the App's manifest moved since the dialog opened (409):
 *   the new origin, for the person to check and allow;
 * - `ranges_refused`: the server refused the ranges (400), in its words, for
 *   under the field;
 * - `gone`: nothing can be allowed now (turned off, shared, no manifest: 409);
 *   the section, read again, says why.
 */
export type AllowPrivateNetworkOutcome =
  | { kind: "allowed" }
  | { kind: "origin_changed"; origin: string }
  | { kind: "ranges_refused"; message: string | null }
  | { kind: "gone" };

/**
 * The private-network access section of an App made on this Server
 * (`clientRowId`, the App's row id; null: no section), read while the App
 * editor is open: GET `/integrations/clients/:id/private-network-access`.
 * Only owners and admins get an answer (anyone else a 404), so on any failure
 * there is no section. `reloadToken`: a new value reads it again (the App's
 * record changed: its manifest URL, its sharing), keeping the view meanwhile.
 *
 * `allow` sends exactly `{ origin, addressRanges }`, the origin as shown,
 * through the approver's second step (as the server vouch); `remove` deletes
 * it (no second step). Both take the route's answer as the new view.
 * refusal-ok: by status, as useOwnServerCardButtons: every 409 means the
 * section must be read again (the manifest moved, or the App can no longer
 * have one), every 400 is the ranges (the origin is sent as the server gave
 * it); the server's sentence is shown as sent.
 */
export function useAppPrivateNetworkAccess(clientRowId: string | null, reloadToken?: string) {
  const [loaded, setLoaded] = useState<{ clientRowId: string; view: AppPrivateNetworkAccess | null } | null>(null);

  const read = useCallback(async (id: string) => {
    try {
      const { data } = await api.get(`/integrations/clients/${id}/private-network-access`);
      return readAppPrivateNetworkAccess(data);
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!clientRowId) return;
    let live = true;
    void read(clientRowId).then((view) => { if (live) setLoaded({ clientRowId, view }); });
    return () => { live = false; };
  }, [clientRowId, read, reloadToken]);

  const allow = useCallback(async (origin: string, addressRanges: string[]): Promise<AllowPrivateNetworkOutcome> => {
    const id = clientRowId;
    if (!id) return { kind: "gone" };
    try {
      const { data } = await withSecondFactorStepUp(
        () => api.put(`/integrations/clients/${id}/private-network-access`, { origin, addressRanges }),
        "privateNetwork",
      );
      setLoaded({ clientRowId: id, view: readAppPrivateNetworkAccess(data) });
      return { kind: "allowed" };
    } catch (error) {
      const status = getApiErrorResponse(error)?.status;
      if (status === 400) return { kind: "ranges_refused", message: refusalSentenceOf(error) };
      if (status !== 409) throw error;
      const view = await read(id);
      setLoaded({ clientRowId: id, view });
      return view && appPrivateNetworkCanAllow(view) && view.manifestOrigin !== origin
        ? { kind: "origin_changed", origin: view.manifestOrigin! }
        : { kind: "gone" };
    }
  }, [clientRowId, read]);

  const remove = useCallback(async () => {
    const id = clientRowId;
    if (!id) return;
    const { data } = await api.delete(`/integrations/clients/${id}/private-network-access`);
    setLoaded({ clientRowId: id, view: readAppPrivateNetworkAccess(data) });
  }, [clientRowId]);

  const settled = clientRowId !== null && loaded?.clientRowId === clientRowId;
  return { view: settled ? loaded.view : null, settled, allow, remove };
}
