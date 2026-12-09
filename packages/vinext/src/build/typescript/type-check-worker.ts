/**
 * Worker thread entry for the compiler-API type check (type-check.ts).
 *
 * `next build` runs this step in a worker so the compiler's memory is
 * released before the build continues (packages/next/src/build/type-check.ts).
 * The worker prints nothing itself: each line goes to the main thread, which
 * prints it in order with the rest of the build output, then the worker
 * reports whether the check passed.
 *
 * type-check.ts only starts this file as the compiled `.js` sibling of
 * `type-check.js`, so its relative imports load the same compiled modules.
 */
import { parentPort, workerData } from "node:worker_threads";
import { formatInfo, formatWarn, type TypeCheckLog } from "./log.js";
import {
  verifyAndRunTypeScript,
  type VerifyTypeScriptOptions,
  type VerifyTypeScriptResult,
} from "./verify-typescript-setup.js";

export type TypeCheckWorkerData = { options: VerifyTypeScriptOptions; color: boolean };

export type TypeCheckWorkerMessage =
  | { type: "log"; stream: "stdout" | "stderr"; text: string }
  | { type: "done"; result: VerifyTypeScriptResult }
  | { type: "failed" };

const port = parentPort;
if (port) {
  const { options, color } = workerData as TypeCheckWorkerData;
  const post = (message: TypeCheckWorkerMessage) => port.postMessage(message);
  const log: TypeCheckLog = {
    color,
    info: (text) => post({ type: "log", stream: "stdout", text: formatInfo(text) }),
    warn: (text) => post({ type: "log", stream: "stderr", text: formatWarn(color, text) }),
    log: (text) => post({ type: "log", stream: "stdout", text }),
    error: (text) => post({ type: "log", stream: "stderr", text }),
  };
  verifyAndRunTypeScript(options, log).then(
    (result) => post({ type: "done", result }),
    // verifyAndRunTypeScript printed the error already.
    () => post({ type: "failed" }),
  );
}
