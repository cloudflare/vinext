// A second root layout, whose root param nothing gives a value: the build must
// still fail for it after the binding-dependent route is skipped.
export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
