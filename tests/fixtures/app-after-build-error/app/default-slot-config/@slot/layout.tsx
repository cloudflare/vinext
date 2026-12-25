// Not in the rendered tree when the slot is unmatched: Next.js renders the
// slot's default as a bare `__DEFAULT__` node, without this layout, so its
// force-static doesn't cover the default's `revalidate = 0`.
export const dynamic = "force-static";

export default function SlotLayout({ children }: { children: React.ReactNode }) {
  return <aside>{children}</aside>;
}
