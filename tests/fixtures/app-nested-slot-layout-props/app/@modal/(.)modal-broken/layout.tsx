import type { ReactNode } from "react";

export default function Layout(props: { sidebar: ReactNode; panel: ReactNode }) {
  return (
    <div id="intercepting-modal-broken-layout">
      <div id="intercepted-modal-broken-sidebar">{props.sidebar}</div>
      <div id="intercepted-modal-broken-panel">{props.panel}</div>
    </div>
  );
}
