// A Route Handler that answers with a Flight body and its own shared-cache
// policy, so a fetch action's redirect here streams it with that policy.
export function GET() {
  return new Response('0:"action-cache-control-rsc-route"\n', {
    headers: {
      "Cache-Control": "public, s-maxage=300",
      "Content-Type": "text/x-component",
    },
  });
}
