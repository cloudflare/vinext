// Used by Vitest: dev-cache-control.test.ts. A hybrid Pages page whose path
// has a cacheable next.config Cache-Control rule.
export function getServerSideProps() {
  return { props: { rendered: true } };
}

export default function DevCacheControlConfigPage() {
  return <p id="dev-cache-control-config">hybrid Pages page</p>;
}
