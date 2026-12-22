// A param value that can't be serialized, nested in an array: malformed
// output, which the plain build must still reject.
export async function generateStaticParams() {
  return [{ region: [1n] }];
}

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
