// A page without segment config whose render throws without using a dynamic
// API. vinext prerenders it speculatively, and, as in `next build`, its error
// fails the build.
export default function Page(): React.ReactNode {
  throw new Error("boom from speculative page render");
}
