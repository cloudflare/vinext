// A file-shaped path: with trailingSlash, the request pipeline serves it
// without a trailing slash.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue() }));
}
