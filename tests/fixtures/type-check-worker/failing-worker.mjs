// Stands in for build/typescript/type-check-worker.js: prints a type error
// through the main thread, then reports the failed check.
import { parentPort, workerData } from "node:worker_threads";

parentPort.postMessage({
  type: "log",
  stream: "stderr",
  text: `Type error: in ${workerData.options.dir}`,
});
parentPort.postMessage({ type: "failed" });
