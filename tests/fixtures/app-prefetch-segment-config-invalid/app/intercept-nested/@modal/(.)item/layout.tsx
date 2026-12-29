import type { ReactNode } from "react";

// The intercepting route's layout owns its own @info slot.
export default function ItemModalLayout({
  children,
  info,
}: {
  children: ReactNode;
  info: ReactNode;
}) {
  return (
    <div>
      {children}
      {info}
    </div>
  );
}
