type ServerActionClient = typeof import("./app-browser-server-action-client.js");

/**
 * Load the lazy Server Action client chunk. A tab opened before a deploy can
 * 404 on it, and the browser caches the failed import, so reload the document
 * instead of leaving every later action broken. The action never ran, so its
 * caller still gets the load error.
 */
export async function loadServerActionClientOrReload(
  load: () => Promise<ServerActionClient>,
  reload: () => void,
): Promise<ServerActionClient> {
  try {
    return await load();
  } catch (error) {
    reload();
    throw error;
  }
}
