import { cookies } from "next/headers";
import Link from "next/link";

// Intentionally omits `export const dynamic = "force-dynamic"`: the route has
// no dynamic segments, and only opts into dynamic rendering at runtime by
// reading cookies() in this shared layout.
export default async function RuntimeDynamicPartialLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await cookies();
  return (
    <div>
      <p data-testid="runtime-dynamic-layout-render">{crypto.randomUUID()}</p>
      <nav>
        <Link href="/partial-layout-runtime-dynamic/a" prefetch={false}>
          Runtime Page A
        </Link>
        <Link href="/partial-layout-runtime-dynamic/b" prefetch={false}>
          Runtime Page B
        </Link>
      </nav>
      {children}
    </div>
  );
}
