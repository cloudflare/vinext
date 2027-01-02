// Malformed output, which Next.js rejects in every mode: vinext's own check,
// never skipped as a generator that may need the Workers runtime.
export async function generateStaticParams() {
  return [null];
}

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
