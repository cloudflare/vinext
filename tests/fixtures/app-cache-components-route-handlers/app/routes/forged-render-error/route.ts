// A static handler that sends the build-internal render-error header itself:
// it must not fail the build.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue() }), {
    headers: { "x-vinext-prerender-render-error": "1" },
  });
}
