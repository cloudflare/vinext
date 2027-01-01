import type { ReactNode } from "react";

export default function Layout({ baz }: { baz: ReactNode }) {
  return <div>{baz}</div>;
}
