const hot = import.meta.hot;

type PagesDevRouter = {
  replace(
    url: string,
    as: undefined,
    options: { _vinextHmrRefresh: true; scroll: false },
  ): Promise<boolean>;
};

let finishHydration!: () => void;
const ready = new Promise<void>((resolve) => {
  finishHydration = resolve;
});
const pendingPages = new Set<string>();
let router: PagesDevRouter | undefined;
let hydrationFailed = false;
let applyingClientUpdate = false;
let reloadPending = false;
let refreshScheduled = false;

function scheduleDataRefresh(): void {
  if (
    !router ||
    applyingClientUpdate ||
    reloadPending ||
    refreshScheduled ||
    pendingPages.size === 0
  ) {
    return;
  }
  refreshScheduled = true;
  requestAnimationFrame(() => {
    refreshScheduled = false;
    if (applyingClientUpdate || reloadPending) return;
    const page = window.__NEXT_DATA__?.page;
    const refreshCurrentPage = page && pendingPages.has(page);
    pendingPages.clear();
    if (refreshCurrentPage) {
      const { pathname, search, hash } = window.location;
      void router
        ?.replace(pathname + search + hash, undefined, {
          _vinextHmrRefresh: true,
          scroll: false,
        })
        .catch(console.error);
    }
  });
}

// Vite awaits these hooks before applying a client update or a full reload.
hot?.on("vite:beforeUpdate", () => {
  applyingClientUpdate = true;
  return ready;
});
hot?.on("vite:afterUpdate", () => {
  applyingClientUpdate = false;
  if (hydrationFailed) {
    // The initial React tree never committed. Mount it afresh after the fix.
    window.location.reload();
    return;
  }
  scheduleDataRefresh();
});
hot?.on("vite:beforeFullReload", (payload) => {
  // Middleware and route-table changes reload the entire document.
  if (!(payload as { path?: string }).path) reloadPending = true;
  return ready;
});
hot?.on("vinext:pages-data-update", (data) => {
  if (!Array.isArray(data)) return;
  for (const page of data) {
    if (typeof page === "string") pendingPages.add(page);
  }
  const page = window.__NEXT_DATA__?.page;
  if (hydrationFailed && page && pendingPages.has(page) && !reloadPending) {
    window.location.reload();
    return;
  }
  scheduleDataRefresh();
});

export async function startPagesDevHydration(
  loadEntry: () => Promise<{ default: () => Promise<PagesDevRouter> }>,
): Promise<void> {
  try {
    const entry = await loadEntry();
    router = await entry.default();
  } catch (error) {
    hydrationFailed = true;
    throw error;
  } finally {
    finishHydration();
    scheduleDataRefresh();
  }
}
