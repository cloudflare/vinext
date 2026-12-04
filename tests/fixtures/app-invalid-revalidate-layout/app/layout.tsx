// Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/fixtures/layout
export const revalidate = "1";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
