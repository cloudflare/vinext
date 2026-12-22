// A Pages-only build: getStaticPaths runs through the Node production
// server's own prerender endpoint (prod-server.ts), not the App bundle's.
// `next build` logs the error and `Failed to collect page data for /paths/[slug]`.
export async function getStaticPaths(): Promise<never> {
  throw new Error("boom from getStaticPaths");
}

export async function getStaticProps({ params }: { params: { slug: string } }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }: { slug: string }) {
  return <p>{slug}</p>;
}
