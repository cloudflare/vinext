export default function SettingsLayout({
  children,
  panel,
}: {
  children: React.ReactNode;
  panel: React.ReactNode;
}) {
  return (
    <section>
      {children}
      {panel}
    </section>
  );
}
