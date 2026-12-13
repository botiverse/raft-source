import { useCallback, useEffect, useState } from "react";
import api from "../../api/client";
import { readCardButtons, readLinkPreviewRegistration } from "./connected-apps/ownServerCardButtons";
import type { AllowCardButtonsOutcome, CardButtonsRead, LinkPreviewRegistration } from "./connected-apps/ownServerCardButtons";

/** One read of GET .../action-endpoint: the Card buttons section's view, and the link-preview registration beside it. */
type ActionEndpointRead = { view: CardButtonsRead; linkPreviews: LinkPreviewRegistration | null };

const pathOf = (clientRowId: string) => `/integrations/clients/${clientRowId}/action-endpoint`;

/**
 * refusal-ok: by status and data: every 409 the allow route sends (endpoint changed, none yet,
 * pending review, official app, approve update required) means the section must be read again; whether
 * the person is shown a changed endpoint comes from that fresh read, not from the code.
 */
function isConflict(error: unknown): boolean {
  return (error as { response?: { status?: unknown } } | null)?.response?.status === 409;
}

/**
 * The Card buttons section (RFC 076 §17, #proj-apps:#73) of an App
 * (`clientRowId`, the App's row id; null: no section): in the editor of an App
 * made on this Server, and on the page of an App installed here. Reads
 * GET .../action-endpoint while it is open: only this Server's owners and
 * admins get an answer, anyone else a 404, as does an App with no link preview
 * registration or one not installed here; then, as on any failure, there is no
 * section. An official App reads as `official` (one line, nothing to change).
 *
 * `allow` allows the endpoint in force the first time (or switches an
 * own-Server App's buttons back on), sending exactly the endpoint the person
 * was shown; if the App changed it meanwhile (409), the answer is read again
 * and the new one comes back for them to check, unless the read is
 * `endpoint_changed` (someone allowed it meanwhile, then the App changed it):
 * that is approved in Approve update only, so the allow is `gone`. `withdraw` withdraws the allow (or switches an
 * own-Server App's buttons off). Both read the section again after; other
 * failures throw.
 *
 * `linkPreviews`: the App's link-preview registration from the same read (its origin and paths, read-only), for its
 * Cards and links tab; null where the read gives none (no registration, not this Server's admin, any failure).
 */
export function useOwnServerCardButtons(clientRowId: string | null, { installed = false, reloadToken }: { installed?: boolean; reloadToken?: number } = {}) {
  const [loaded, setLoaded] = useState<{ clientRowId: string } & ActionEndpointRead | null>(null);

  const read = useCallback(async (id: string): Promise<ActionEndpointRead> => {
    try {
      const { data } = await api.get(pathOf(id));
      return { view: readCardButtons(data, { installed }), linkPreviews: readLinkPreviewRegistration(data) };
    } catch {
      return { view: null, linkPreviews: null };
    }
  }, [installed]);

  // A new `reloadToken` (a change made elsewhere, Approve update) reads again;
  // the view read before stays until the answer replaces it.
  useEffect(() => {
    if (!clientRowId) return;
    let live = true;
    void read(clientRowId).then((answer) => { if (live) setLoaded({ clientRowId, ...answer }); });
    return () => { live = false; };
  }, [clientRowId, read, reloadToken]);

  const reload = useCallback(async (id: string) => {
    const answer = await read(id);
    setLoaded({ clientRowId: id, ...answer });
    return answer.view;
  }, [read]);

  const allow = useCallback(async (actionEndpoint: string): Promise<AllowCardButtonsOutcome> => {
    const id = clientRowId;
    if (!id) return { kind: "gone" };
    try {
      await api.put(`${pathOf(id)}/own-server-actions`, { action_endpoint: actionEndpoint });
    } catch (error) {
      if (!isConflict(error)) throw error;
      const read = await reload(id);
      const view = read?.kind === "view" ? read.view : null;
      const next = view?.actionEndpoint;
      return view && next && next !== actionEndpoint && (view.state === "not_allowed" || view.state === "off")
        ? { kind: "endpoint_changed", actionEndpoint: next }
        : { kind: "gone" };
    }
    await reload(id);
    return { kind: "allowed" };
  }, [clientRowId, reload]);

  const withdraw = useCallback(async () => {
    const id = clientRowId;
    if (!id) return;
    await api.delete(`${pathOf(id)}/own-server-actions`);
    await reload(id);
  }, [clientRowId, reload]);

  const settled = clientRowId !== null && loaded?.clientRowId === clientRowId;
  const view = settled ? loaded.view : null;
  const linkPreviews = settled ? loaded.linkPreviews : null;
  // `settled`: the App's answer is in (a null view then means there is no section, not that it is still loading).
  return { view, linkPreviews, settled, allow, withdraw };
}
