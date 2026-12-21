// getStaticPaths without getStaticProps, under `fallback: false`. Next.js dev
// still calls getStaticPaths, so an unlisted path 404s before the render's
// usage error (base-server.ts, pages-handler.ts `NoFallbackError`).
export async function getStaticPaths() {
  return { paths: ["/no-props/listed"], fallback: false };
}

export default function Page() {
  return <p>no getStaticProps</p>;
}
