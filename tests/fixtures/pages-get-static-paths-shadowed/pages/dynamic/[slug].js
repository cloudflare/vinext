// A valid dynamic SSG page whose only generated path is shadowed by a
// next.config redirect, so the prerender never renders it. Next.js calls
// getStaticPaths once per build (build/utils.ts `isPageStatic`); a second call
// from the build prerender throws here.
let staticPathsCalls = 0;

export async function getStaticPaths() {
  staticPathsCalls += 1;
  if (staticPathsCalls > 1) {
    throw new Error(`getStaticPaths called ${staticPathsCalls} times`);
  }
  return { paths: [{ params: { slug: "a" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }) {
  return <p>dynamic {slug}</p>;
}
