import { cookies } from "next/headers";

// generateStaticParams runs without a request, so Next.js rejects request
// APIs there: the root param can't come from the request's cookie.
export async function generateStaticParams() {
  const lang = (await cookies()).get("lang")?.value;
  return lang ? [{ lang }] : [];
}

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
