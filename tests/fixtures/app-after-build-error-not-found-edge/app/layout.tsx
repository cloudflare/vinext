// `runtime = "edge"` in the root layout leaves its pages dynamic, but not the
// 404 page: /_not-found is an entry of its own whose page file is Next.js'
// built-in one (build/route-discovery.ts), which inherits nothing from the
// app's layouts (build/get-static-info-including-layouts.ts).
export const runtime = "edge";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
