// With `pageExtensions: ["tsx", "js"]` this is the segment's layout, and the
// page below inherits its runtime.
export const runtime = "edge";

export default function EdgeLayout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
