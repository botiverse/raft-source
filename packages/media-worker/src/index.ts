import { handleMediaRequest, type MediaWorkerEnv } from "./handler";

export default {
  async fetch(request: Request, env: MediaWorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleMediaRequest(request, env, ctx);
  },
};
