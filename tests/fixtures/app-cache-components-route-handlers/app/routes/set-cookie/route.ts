// A cookie on the handler's own Response isn't request data: Next.js's
// exportAppRoute stores it with the other outgoing headers.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue() }), {
    headers: { "set-cookie": "flavor=build; Path=/" },
  });
}
