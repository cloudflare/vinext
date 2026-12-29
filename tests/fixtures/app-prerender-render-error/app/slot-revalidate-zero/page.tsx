// A page without segment config whose render throws, beside a slot that
// exports `revalidate = 0`.
export default function Page(): React.ReactNode {
  throw new Error("boom from page beside a revalidate = 0 slot");
}
