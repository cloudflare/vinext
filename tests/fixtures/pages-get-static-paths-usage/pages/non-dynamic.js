// getStaticPaths on a page without dynamic segments. Next.js's render throws
// "getStaticPaths is only allowed for dynamic SSG pages" (render.tsx).
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>non-dynamic page</p>;
}
