import type { CdnCacheAdapter } from "vinext/shims/cdn-cache";

// A no-op shared cache: the fixture only builds a multi-stage output.
export default (): CdnCacheAdapter => ({
  ownsBackgroundRevalidation: false,
  async get() {
    return null;
  },
  async set() {},
  buildResponseHeaders() {
    return {};
  },
});
