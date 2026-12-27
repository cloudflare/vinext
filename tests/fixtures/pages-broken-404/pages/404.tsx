// A custom 404 that fails while its module evaluates. Next.js loads the 404
// page before its `is404Page` subresource check, so the failure surfaces
// instead of the plain-text 404.
if (typeof window === "undefined") {
  throw new Error("custom 404 failed to load");
}

export default function NotFound() {
  return <div id="route">not found</div>;
}
