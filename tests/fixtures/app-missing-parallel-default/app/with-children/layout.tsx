import type { ReactNode } from "react";

export default function Layout(props: { children: ReactNode; header: ReactNode }) {
  return (
    <section>
      {props.header}
      {props.children}
    </section>
  );
}
