import type { ReactNode } from "react";

export default function Layout(props: { children: ReactNode; side: ReactNode; aside: ReactNode }) {
  return (
    <section>
      {props.side}
      {props.aside}
      {props.children}
    </section>
  );
}
