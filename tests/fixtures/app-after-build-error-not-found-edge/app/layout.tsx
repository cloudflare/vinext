// `runtime = "edge"` in the root layout leaves the 404 page dynamic:
// /_not-found inherits it from app/layout
// (build/get-static-info-including-layouts.ts), and Next.js' build never
// exports an edge-runtime page (build/index.ts).
export const runtime = "edge";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
