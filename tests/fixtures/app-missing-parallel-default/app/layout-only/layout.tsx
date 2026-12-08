import type { ReactNode } from "react";

export default function Layout(props: { children: ReactNode; panel: ReactNode }) {
  return (
    <section>
      {props.panel}
      {props.children}
    </section>
  );
}
