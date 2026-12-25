// The intercepting route's layout owns its own @info slot.
export default function ClipInterceptLayout({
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
