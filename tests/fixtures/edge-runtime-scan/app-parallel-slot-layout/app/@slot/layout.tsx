// A layout inside the slot sets the slot branch's runtime, which the route
// takes when the main page leaves it unset.
export const runtime = "edge";

export default function SlotLayout({ children }: { children: React.ReactNode }) {
  return <aside>{children}</aside>;
}
