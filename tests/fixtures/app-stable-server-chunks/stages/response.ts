import { loadVinextResponseStage } from "vinext/server/response-stage";

export default {
  async fetch(request: Request): Promise<Response> {
    const { handleResponseStage } = await loadVinextResponseStage();
    return handleResponseStage(
      request,
      {},
      { hostRuntime: "node" },
      undefined,
      async () => new Response(null, { status: 502 }),
      { cache: "bypass" },
    );
  },
};
