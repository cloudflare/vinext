// The intercepting route's layout owns its own @info slot.
export default function ShotModalLayout({
  children,
  info,
}: {
  children: React.ReactNode;
  info: React.ReactNode;
}) {
  return (
    <>
      {children}
      {info}
    </>
  );
}
