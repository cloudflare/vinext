import type { ReactNode } from "react";

export default function Layout(props: { children: ReactNode; metrics: ReactNode }) {
  return (
    <section>
      {props.metrics}
      {props.children}
    </section>
  );
}
