import type { ReactNode } from "react";

// Defines head data between the two forks. The inner fork's `children` is the
// built-in default, so @inner, which defines none of its own, heads the inner
// fork, and inherits this layout's definition at the outer one.
export const metadata = {
  title: "inner layout title",
};

export default function Layout({ children, inner }: { children: ReactNode; inner: ReactNode }) {
  return (
    <>
      {children}
      {inner}
    </>
  );
}
