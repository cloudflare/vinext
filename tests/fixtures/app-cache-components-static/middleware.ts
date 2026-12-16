// Fetches in middleware belong to the middleware, not to the page it lets
// through, so they don't make /middleware-fetch dynamic, whether bare or
// no-store. That includes its waitUntil work, which fetches only once the page
// render has started.
const GATE = Symbol.for("vinext.test.middlewareFetchGate");

type Gate = { pageStarted: () => void; waitUntilDone: Promise<void> };

export async function middleware(
  _request: Request,
  event: { waitUntil(promise: Promise<unknown>): void },
) {
  await (await fetch("data:text/plain,middleware-value")).text();
  await (await fetch("data:text/plain,middleware-no-store", { cache: "no-store" })).text();
  let pageStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    pageStarted = resolve;
  });
  const waitUntilDone = (async () => {
    await started;
    await (await fetch("data:text/plain,middleware-wait-until-value")).text();
    await (
      await fetch("data:text/plain,middleware-wait-until-no-store", { cache: "no-store" })
    ).text();
  })();
  const gate: Gate = { pageStarted, waitUntilDone };
  Reflect.set(globalThis, GATE, gate);
  event.waitUntil(waitUntilDone);
}

export const config = { matcher: "/middleware-fetch" };
