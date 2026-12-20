"use client";

import FlowWorker from "./flow-worker.js?worker";

export function WorkerStarter() {
  return <button onClick={() => new FlowWorker()}>Start</button>;
}
