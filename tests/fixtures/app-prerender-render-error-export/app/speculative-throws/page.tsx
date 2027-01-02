// A page without segment config whose render throws. vinext prerenders it
// speculatively, and, as in `next build` with `output: "export"`, its error
// fails the static export instead of leaving the page out of it.
export default function Page(): React.ReactNode {
  throw new Error("boom from speculative page in a static export");
}
