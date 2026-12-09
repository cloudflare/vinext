/**
 * The part of the Server Action client chunk the browser entry calls. The
 * chunk's module satisfies it, and so does the stand-in a reloading document
 * resolves actions with.
 */
export type ServerActionClient = Pick<
  typeof import("./app-browser-server-action-client.js"),
  "invokeClientServerAction"
>;

export type ServerActionClientLoader = {
  /**
   * Start loading the client chunk now. The promise settles once it loaded or
   * failed to; a failure is left for the first action to handle.
   */
  preload(): Promise<void>;
  /**
   * Run `invoke` with the client: synchronously when the chunk has loaded, so
   * the action's request leaves in the caller's task as in Next.js, otherwise
   * once it loads (or after `reload`, when it can't).
   */
  run<T>(invoke: (client: ServerActionClient) => Promise<T>, reload: () => boolean): Promise<T>;
};

/**
 * The Server Action client chunk, preloaded so an action is sent right away.
 *
 * Next.js ships its server-action reducer with the router: a call dispatches
 * synchronously and the reducer only awaits `encodeReply` (microtasks) before
 * `fetch` (app-router-instance.ts `dispatchAction`, server-action-reducer.ts
 * `fetchServerAction`). vinext keeps the client in its own chunk (#2222), and
 * loading it on the first call put at least one task, a module fetch, between
 * the call and its request. A page that navigates or reloads in that window
 * (Next.js's app-static "updateTag … from server action" clicks a
 * fire-and-forget action and reloads at once) unloads before the request is
 * sent, so the action never runs. Loading the chunk during bootstrap, and
 * invoking the loaded client without an `await`, restores Next.js's ordering.
 */
export function createServerActionClientLoader(
  load: () => Promise<ServerActionClient>,
): ServerActionClientLoader {
  let loaded: ServerActionClient | null = null;
  let loading: Promise<ServerActionClient> | null = null;
  const start = (): Promise<ServerActionClient> =>
    (loading ??= load().then(
      (client) => (loaded = client),
      (error: unknown) => {
        // The browser caches a failed import, but a later attempt re-asks
        // `load`, and the first action decides whether to reload.
        loading = null;
        throw error;
      },
    ));
  return {
    preload() {
      return start().then(
        () => undefined,
        () => undefined,
      );
    },
    run(invoke, reload) {
      if (loaded) return invoke(loaded);
      return loadServerActionClientOrReload(start, reload).then(invoke);
    },
  };
}

/**
 * Load the lazy Server Action client chunk. A tab opened before a deploy can
 * 404 on it, and the browser caches the failed import, so reload the document
 * instead of leaving every later action broken.
 */
export async function loadServerActionClientOrReload(
  load: () => Promise<ServerActionClient>,
  reload: () => boolean,
): Promise<ServerActionClient> {
  try {
    return await load();
  } catch (error) {
    if (!reload()) throw error;
    // The document is reloading. Resolve the action with no result, as the
    // action client does after an action redirect that hard-navigates.
    const reloadingClient: ServerActionClient = {
      invokeClientServerAction: async () => undefined,
    };
    return reloadingClient;
  }
}
