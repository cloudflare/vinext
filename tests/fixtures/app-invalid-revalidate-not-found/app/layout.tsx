// Next.js's /_not-found page renders below the root layout, whose fetchCache
// applies to the not-found page's fetches.
export const fetchCache = "force-no-store";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
