// Preloaded with `node --import` into `vinext start`. Counts every dynamic
// import() through Node's "module.import" tracing channel, and answers the
// parent over IPC: "reset" clears the count, "report" sends it back.
import diagnosticsChannel from "node:diagnostics_channel";
import path from "node:path";

const counts = new Map();
diagnosticsChannel.tracingChannel("module.import").subscribe({
  start(message) {
    const parent = message?.parentURL ? path.basename(String(message.parentURL)) : "?";
    const key = `${message?.url ?? "?"} <- ${parent}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  },
  end() {},
  asyncStart() {},
  asyncEnd() {},
  error() {},
});

process.on("message", (message) => {
  if (message === "reset") {
    counts.clear();
    process.send?.({ type: "reset" });
  } else if (message === "report") {
    process.send?.({ type: "report", counts: [...counts.entries()] });
  }
});
