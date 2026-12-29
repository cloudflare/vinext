// A large response header the client accepts on its own: the build's
// prerender marker must not repeat it and overflow the header limit.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue() }), {
    headers: { "x-large": "a".repeat(10_000) },
  });
}
