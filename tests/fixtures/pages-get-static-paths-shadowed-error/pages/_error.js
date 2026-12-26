// A custom _error with getStaticPaths and no custom /404. `next build` renders
// _error as the static 404 without routing (build/index.ts), and its render
// throws, so the build fails even when a catch-all redirect answers every path.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
