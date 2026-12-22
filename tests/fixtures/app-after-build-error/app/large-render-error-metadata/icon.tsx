import { after } from "next/server";

// A route can set the build's render-error header name itself, with a value
// that leaves less room under the HTTP client's header limit than the encoded
// task error takes. The failed task still fails the build with its message.
export default function Icon(): Response {
  after(() => {
    throw new Error(
      `My cool error thrown inside after on route "/large-render-error-metadata/icon" ${"错".repeat(500)}`,
    );
  });
  return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
    headers: {
      "content-type": "image/svg+xml",
      "x-vinext-prerender-render-error": "x".repeat(13_500),
    },
  });
}
