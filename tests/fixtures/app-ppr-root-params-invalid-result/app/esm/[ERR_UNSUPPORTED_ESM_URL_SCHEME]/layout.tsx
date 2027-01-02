// A root param nothing gives a value, whose name looks like a Node module
// error: the root param error names it, and must still fail the build.
export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
