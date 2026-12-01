// No page is below this slot layout, and the slot renders its default, so
// Next.js neither analyzes nor collects it: the build succeeds.
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function ExtraLayout({ children }: { children: React.ReactNode }) {
  return children;
}
