export default function Root({
  children,
  panel,
}: {
  children: React.ReactNode;
  panel: React.ReactNode;
}) {
  return (
    <html>
      <body>
        {children}
        {panel}
      </body>
    </html>
  );
}
