// No default export. Next.js loads unauthorized.js only with
// `experimental.authInterrupts`, which this app leaves off, so it never checks
// it: every route, and a route miss, still renders.
export function Unauthorized() {
  return <p>unauthorized</p>;
}
