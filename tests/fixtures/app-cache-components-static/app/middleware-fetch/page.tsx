// A static page behind a middleware that makes uncached fetches, one of them
// from its waitUntil work while this page renders.
const GATE = Symbol.for("vinext.test.middlewareFetchGate");

type Gate = { pageStarted: () => void; waitUntilDone: Promise<void> };

export default async function MiddlewareFetchPage() {
  const gate = Reflect.get(globalThis, GATE) as Gate | undefined;
  if (gate) {
    gate.pageStarted();
    await gate.waitUntilDone;
  }
  return <h1 id="middleware-fetch">Behind middleware</h1>;
}
