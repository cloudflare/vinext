export default function RootLayout({
  children,
  extra,
}: {
  children: React.ReactNode;
  extra: React.ReactNode;
}) {
  return (
    <>
      {children}
      {extra}
    </>
  );
}
