// The App lookup's batch form for tests that stand in for `api.get`
// (#proj-workspace:#459). The pages ask GET /oauth/clients/lookup once with
// `server_ids=a,b,…`; a stand-in written for the single form (`server_id=`)
// answers that batch through answeringLookupBatches, which asks it for each
// Server in turn, in order, and returns each answer as the server's batch
// entry: a resolved answer is 200 with its data, a rejection with a response
// is that status and data, any other rejection a 500 `lookup_failed`.

type Get = (url: string, config?: { params?: Record<string, unknown> }) => Promise<{ data?: unknown }>;

export function answeringLookupBatches<F>(single: F): F {
  const get = single as unknown as Get;
  const batched: Get = async (url, config) => {
    const serverIds = config?.params?.server_ids;
    if (url !== "/oauth/clients/lookup" || typeof serverIds !== "string") return get(url, config);
    const { server_ids: _serverIds, ...params } = config!.params!;
    const results: Array<{ serverId: string; status: number; body: unknown }> = [];
    for (const serverId of serverIds.split(",")) {
      try {
        const response = await get(url, { ...config, params: { ...params, server_id: serverId } });
        results.push({ serverId, status: 200, body: response.data });
      } catch (err) {
        const response = (err as { response?: { status?: unknown; data?: unknown } } | null)?.response;
        results.push(typeof response?.status === "number"
          ? { serverId, status: response.status, body: response.data }
          : { serverId, status: 500, body: { error: "Failed to load OAuth client", code: "lookup_failed" } });
      }
    }
    return { data: { results } };
  };
  return batched as unknown as F;
}
