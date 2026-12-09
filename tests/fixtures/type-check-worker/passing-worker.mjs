// A worker whose check passes.
import { parentPort } from "node:worker_threads";

parentPort.postMessage({
  type: "done",
  result: { version: "6.0.3", typeCheckMode: "typescript-api", result: { incremental: false } },
});
