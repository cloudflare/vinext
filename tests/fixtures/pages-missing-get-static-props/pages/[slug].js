// Ported from Next.js: test/e2e/catches-missing-getStaticProps/pages/[slug].js
// https://github.com/vercel/next.js/blob/canary/test/e2e/catches-missing-getStaticProps/pages/%5Bslug%5D.js
export async function getStaticPaths() {
  return { paths: ["/hello", "/world"], fallback: true };
}

export default function Page() {
  return <p>something is missing</p>;
}
