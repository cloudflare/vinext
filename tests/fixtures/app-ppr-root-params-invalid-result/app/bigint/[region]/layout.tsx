// A bigint nested in an array, which JSON can't carry, for a non-repeat
// param: malformed output, which the plain build must still reject.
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
