// A dynamic getStaticProps page without getStaticPaths. Next.js's render, and
// `next build`, throw "getStaticPaths is required for dynamic SSG pages"
// (render.tsx, build/utils.ts isPageStatic).
export async function getStaticProps() {
  return { props: {} };
}

export default function Page() {
  return <p>ssg page</p>;
}
