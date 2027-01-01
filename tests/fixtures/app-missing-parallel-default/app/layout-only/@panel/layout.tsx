import type { ReactNode } from "react";

export default function PanelLayout(props: { children: ReactNode }) {
  return <aside>{props.children}</aside>;
}
