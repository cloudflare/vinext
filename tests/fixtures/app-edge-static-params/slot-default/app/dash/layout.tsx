export default function DashLayout({
  children,
  extra,
}: {
  children: React.ReactNode;
  extra: React.ReactNode;
}) {
  return (
    <div>
      {children}
      {extra}
    </div>
  );
}
