declare module "virtual:vinext-request-stage" {
  export const handleRequestStage: import("./server/multi-stage.js").VinextRequestStageHandler;
  export const requestStagePrerenderSecret: string | null;
}

declare module "virtual:vinext-response-stage" {
  export const handleResponseStage: import("./server/multi-stage.js").VinextResponseStageHandler;
  export const invokeCacheFunction:
    | import("./server/multi-stage.js").VinextResponseStageModule["invokeCacheFunction"]
    | undefined;
}
