import Image from "next/legacy/image";

// Ported from Next.js: test/e2e/app-dir/next-image-legacy-src-with-query-without-local-patterns/app/page.tsx
export default function Page() {
  return <Image src="/test.png?v=1" alt="test" width={100} height={100} />;
}
