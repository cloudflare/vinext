import type { ReactNode } from "react";

export const metadata = {
  title: {
    default: "conditional layout title",
    template: "[%s]",
  },
};

// Renders only children: the slots' metadata errors must not reach the page.
export default function Layout({
  children,
}: {
  children: ReactNode;
  error: ReactNode;
  login: ReactNode;
  viewportError: ReactNode;
}) {
  return children;
}
