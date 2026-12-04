import api from "../../api/client";
import { isAppNotAvailableError } from "./loginErrors";

/** Most Servers one lookup request answers for (the server's CLIENT_LOOKUP_BATCH_MAX). */
export const CLIENT_LOOKUP_BATCH_MAX = 50;

/**
 * One Server's answer to the App's lookup, as the single `server_id=` lookup
 * reads: the App summary (200), not available there (403 `app_not_available`,
 * or a 404: isAppNotAvailableError, RFC 079 D4), or failed (anything else).
 */
export type ClientLookupOutcome =
  | { serverId: string; status: "ok"; data: unknown }
  | { serverId: string; status: "notAvailable" }
  | { serverId: string; status: "failed" };

type BatchEntry = { serverId?: unknown; status?: unknown; body?: unknown };

function outcomeOf(serverId: string, status: unknown, body: unknown): ClientLookupOutcome {
  if (status === 200) return { serverId, status: "ok", data: body };
  if (isAppNotAvailableError({ response: { status, data: body } })) return { serverId, status: "notAvailable" };
  return { serverId, status: "failed" };
}

function statusOf(err: unknown): unknown {
  return (err as { response?: { status?: unknown } } | null)?.response?.status;
}

/** The single form: one request for one Server. */
function lookUpOne(app: { clientId: string; scope: string }, serverId: string): Promise<ClientLookupOutcome> {
  return api.get("/oauth/clients/lookup", { params: { client_id: app.clientId, server_id: serverId, scope: app.scope } })
    .then((response) => outcomeOf(serverId, 200, response.data))
    .catch((err: unknown) => outcomeOf(serverId, statusOf(err), (err as { response?: { data?: unknown } } | null)?.response?.data));
}

async function lookUpBatch(app: { clientId: string; scope: string }, serverIds: readonly string[]): Promise<ClientLookupOutcome[]> {
  let results: unknown;
  try {
    const response = await api.get("/oauth/clients/lookup", {
      params: { client_id: app.clientId, server_ids: serverIds.join(","), scope: app.scope },
    });
    results = (response.data as { results?: unknown } | null)?.results;
  } catch (err) {
    // A server from before the batch form answers 400 (`serverId is required`): ask each Server on its own.
    if (statusOf(err) === 400) return Promise.all(serverIds.map((serverId) => lookUpOne(app, serverId)));
    return serverIds.map((serverId) => ({ serverId, status: "failed" }));
  }
  const entries = Array.isArray(results) ? results as BatchEntry[] : [];
  return serverIds.map((serverId) => {
    const entry = entries.find((candidate) => candidate?.serverId === serverId);
    return entry ? outcomeOf(serverId, entry.status, entry.body) : { serverId, status: "failed" };
  });
}

/**
 * The App's lookup (GET /oauth/clients/lookup) on each of these Servers, in
 * their order: one request per CLIENT_LOOKUP_BATCH_MAX Servers (`server_ids`),
 * each Server's entry read as its own single lookup would be
 * (#proj-workspace:#459).
 */
export async function lookUpClientOnServers(
  app: { clientId: string; scope: string },
  serverIds: readonly string[],
): Promise<ClientLookupOutcome[]> {
  const unique = [...new Set(serverIds)];
  const chunks: string[][] = [];
  for (let start = 0; start < unique.length; start += CLIENT_LOOKUP_BATCH_MAX) {
    chunks.push(unique.slice(start, start + CLIENT_LOOKUP_BATCH_MAX));
  }
  const answers = new Map((await Promise.all(chunks.map((chunk) => lookUpBatch(app, chunk)))).flat()
    .map((outcome) => [outcome.serverId, outcome]));
  return serverIds.map((serverId) => answers.get(serverId) ?? { serverId, status: "failed" });
}
