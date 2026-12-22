import { after } from "next/server";

// A metadata route that answers 200 with the build's render-error header name
// and whose after() work never settles. The header doesn't make it a failed
// render: the build retries the timed-out route, as Next.js' export does.
export default function Icon(): Response {
  after(() => new Promise<never>(() => {}));
  return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
    headers: { "content-type": "image/svg+xml", "x-vinext-prerender-render-error": "1" },
  });
}
