// A dynamic root layout with no page of its own: `/[lang]` renders from the
// `@panel` slot's page, and nothing gives `lang` a value.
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
