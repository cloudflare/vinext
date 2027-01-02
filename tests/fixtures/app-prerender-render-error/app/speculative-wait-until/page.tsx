import { waitUntil } from "cloudflare:workers";

// A page without segment config that calls the Worker runtime's waitUntil(),
// which the build prerender can't provide. Like a binding read, the call
// leaves the page to runtime and cache warming, so the build skips its error.
export default function Page(): React.ReactNode {
  waitUntil(Promise.resolve());
  return <p>scheduled</p>;
}
