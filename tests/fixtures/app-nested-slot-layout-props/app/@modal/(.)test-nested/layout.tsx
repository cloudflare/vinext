import type { ReactNode } from "react";

export default function Layout(props: {
  children?: ReactNode;
  sidebar: ReactNode;
  panel: ReactNode;
}) {
  return (
    <div id="intercepting-layout">
      <div id="intercepted-sidebar">{props.sidebar}</div>
      <div id="intercepted-panel">{props.panel}</div>
    </div>
  );
}
