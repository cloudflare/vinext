import type { VinextResponseStageTransport } from "vinext/server/multi-stage";
import { loadVinextRequestStage } from "vinext/server/request-stage";
import { serializeRequest, startNodeFetchServer } from "../multi-stage-http/http-stage-node";

// A trimmed copy of multi-stage-http's request-stage host: no public assets
// and no internal request-stage endpoint, which these routes never reach.
function internalStageHeaders(): Record<string, string> {
  const token = process.env.VINEXT_STAGE_TOKEN;
  if (!token) throw new Error("Missing VINEXT_STAGE_TOKEN");
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

const assets = {
  async fetch(): Promise<Response> {
    return new Response("Not Found", { status: 404 });
  },
};

const gatewayFetch = async (request: Request): Promise<Response> => {
  const responseOrigin = process.env.VINEXT_RESPONSE_STAGE_ORIGIN;
  if (!responseOrigin) return new Response("Missing response-stage origin", { status: 500 });

  const dispatchResponseStage: VinextResponseStageTransport = async (
    stageRequest,
    props,
    options,
  ) =>
    fetch(new URL("/__vinext_response_stage", responseOrigin), {
      body: JSON.stringify({ options, props, request: await serializeRequest(stageRequest) }),
      headers: internalStageHeaders(),
      method: "POST",
      redirect: "manual",
    });

  const { handleRequestStage } = await loadVinextRequestStage();
  return handleRequestStage(request, {}, { assets, hostRuntime: "node" }, dispatchResponseStage);
};

export default { fetch: gatewayFetch };

startNodeFetchServer(gatewayFetch);
