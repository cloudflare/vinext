// Not in the rendered tree when the slot is unmatched: Next.js renders the
// slot's default as a bare `__DEFAULT__` node, without this layout, so its
// force-dynamic doesn't leave the page dynamic.
export const dynamic = "force-dynamic";

export default function SlotLayout({ children }: { children: React.ReactNode }) {
  return <aside>{children}</aside>;
}
