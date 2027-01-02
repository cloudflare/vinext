// A local server that accepts connections and never answers. Like Next.js, the
// build leaves a fetch with no cache config unissued instead of waiting on it.
import { createServer } from "node:net";

const silentServer = createServer(() => {});
const silentPort = new Promise<number>((resolve) => {
  silentServer.listen(0, "127.0.0.1", () => {
    silentServer.unref();
    const address = silentServer.address();
    resolve(typeof address === "object" && address !== null ? address.port : 0);
  });
});

export default async function Page() {
  const port = await silentPort;
  const response = await fetch(`http://127.0.0.1:${port}/`);
  return <main>Blocks on an unanswered fetch outside Suspense: {response.status}</main>;
}
