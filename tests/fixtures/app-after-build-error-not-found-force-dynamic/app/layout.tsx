// `dynamic = "force-dynamic"` in the root layout leaves the 404 page dynamic:
// Next.js' createComponentTree throws DynamicServerError for it before any
// component of /_not-found renders
// (server/app-render/create-component-tree.tsx).
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
