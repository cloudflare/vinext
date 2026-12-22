// A page without segment config whose render throws. vinext prerenders it
// speculatively and skips it when it fails, since it can't tell that error
// from one a dynamic API read caused, so it doesn't fail the build.
export default function Page(): React.ReactNode {
  throw new Error("boom from speculative page render");
}
