// Without getStaticProps, isPageStatic accepts this _error. Only its render
// rejects getStaticPaths (render.tsx), which `next build` runs when it
// prerenders _error as the static /500: when there is no pages/500
// (build/index.ts `useDefaultStatic500`).
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
