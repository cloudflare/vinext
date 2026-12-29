// An edge runtime page without other segment config whose render throws.
// `next build` leaves an edge page to runtime, so its error fails no build.
export const runtime = "edge";

export default function Page(): React.ReactNode {
  throw new Error("boom from edge page render");
}
