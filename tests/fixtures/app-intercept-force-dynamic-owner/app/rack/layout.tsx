export default function RackLayout({
  aside,
  children,
  modal,
}: {
  aside: React.ReactNode;
  children: React.ReactNode;
  modal: React.ReactNode;
}) {
  return (
    <>
      {children}
      {aside}
      {modal}
    </>
  );
}
