import type { VinextRequestStageTransport } from "vinext/server/multi-stage";
import { loadVinextResponseStage } from "vinext/server/response-stage";
import {
  deserializeRequest,
  startNodeFetchServer,
  type SerializedRequest,
} from "../multi-stage-http/http-stage-node";

// A trimmed copy of multi-stage-http's response-stage host: no host cache and
// no request-stage callback, which these routes never use.
type StageEnvelope = {
  options: { cache: "shared" | "bypass" };
  props: unknown;
  request: SerializedRequest;
};

function isAuthorizedStageRequest(request: Request): boolean {
  const token = process.env.VINEXT_STAGE_TOKEN;
  return token !== undefined && request.headers.get("authorization") === `Bearer ${token}`;
}

const dispatchRequestStage: VinextRequestStageTransport = async () =>
  new Response("Request-stage callback not supported", { status: 501 });

const responseStageFetch = async (transportRequest: Request): Promise<Response> => {
  if (new URL(transportRequest.url).pathname !== "/__vinext_response_stage") {
    return new Response("Not Found", { status: 404 });
  }
  if (!isAuthorizedStageRequest(transportRequest)) {
    return new Response("Unauthorized", { status: 401 });
  }
  const envelope = (await transportRequest.json()) as StageEnvelope;
  const { handleResponseStage } = await loadVinextResponseStage();
  const response = await handleResponseStage(
    deserializeRequest(envelope.request),
    {},
    { hostRuntime: "node" },
    envelope.props,
    dispatchRequestStage,
    envelope.options,
  );
  const headers = new Headers(response.headers);
  headers.set("x-http-response-stage-pid", String(process.pid));
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
};

export default { fetch: responseStageFetch };

startNodeFetchServer(responseStageFetch);
