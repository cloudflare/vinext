import { loadVinextRequestStage } from "vinext/server/request-stage";

// The response stage runs in a separate host the fixture never starts.
export default {
  async fetch(request: Request): Promise<Response> {
    const { handleRequestStage } = await loadVinextRequestStage();
    return handleRequestStage(
      request,
      {},
      { hostRuntime: "node" },
      async () => new Response(null, { status: 502 }),
    );
  },
};
