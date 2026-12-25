// Many long header names, which fit a response on their own: whatever the
// build reads from the prerender server must not repeat them in a header.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  const headers = new Headers();
  for (let i = 0; i < 90; i++) {
    headers.set(`x-${String(i).padStart(2, "0")}-${"n".repeat(93)}`, "1");
  }
  return new Response(JSON.stringify({ value: getSentinelValue() }), { headers });
}
