// A custom Worker entry that delegates to vinext's fetch handler without
// re-exporting the multi-stage adapter's named entrypoints.
import handler from "vinext/server/fetch-handler";

export default {
  fetch: (request, env, ctx) => handler.fetch(request, env, ctx),
};
