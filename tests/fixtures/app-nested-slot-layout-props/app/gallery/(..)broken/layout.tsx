import type { ReactNode } from "react";

export default function Layout(props: { children?: ReactNode; info: ReactNode }) {
  return (
    <div id="intercepting-broken-layout">
      <div id="intercepted-broken-children">{props.children}</div>
      <div id="intercepted-broken-info">{props.info}</div>
    </div>
  );
}
