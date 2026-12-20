/**
 * The "real" fetch the fetch-cache scenario's patched fetch() calls. vinext's
 * fetch-cache.ts captures the original fetch from this global when it loads, so
 * worker.ts imports this module before any vinext code.
 *
 * A fetch of the gated URL waits until the request that made it opens the gate.
 */
export const GATED_ORIGIN_URL = "https://origin.test/gated";

export const origin = {
  /** Fetches of the gated URL. */
  gatedCalls: 0,
  /** Opened by the request whose fetch of the gated URL waits on it. */
  gate: Promise.resolve() as Promise<void>,
  /** Called by each fetch of the gated URL, before it waits. */
  onGatedCall: () => {},
};

(globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.fetchCache.originalFetch")] =
  async (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === GATED_ORIGIN_URL) {
      origin.gatedCalls++;
      origin.onGatedCall();
      await origin.gate;
    }
    return new Response("fresh");
  };
