// No metadata export: nothing in the tree sets metadata for /no-metadata.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
