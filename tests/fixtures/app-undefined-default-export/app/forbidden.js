// No default export. Next.js loads forbidden.js only with
// `experimental.authInterrupts`, which this app leaves off, so it never checks
// it: every route, and a route miss, still renders.
export function Forbidden() {
  return <p>forbidden</p>;
}
