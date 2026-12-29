// Reached only through the rewrite of `/rewrite-source` (next.config.mjs):
// without generateStaticParams, the build doesn't prerender it on its own.
export default function Page(): React.ReactNode {
  throw new Error("boom from rewrite destination");
}
