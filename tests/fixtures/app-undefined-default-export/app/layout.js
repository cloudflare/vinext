// Ported from Next.js: test/e2e/app-dir/undefined-default-export/app/layout.js
export default function Root({ children }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
