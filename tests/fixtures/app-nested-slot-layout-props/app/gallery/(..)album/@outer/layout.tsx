import type { ReactNode } from "react";

export default function Layout(props: { children: ReactNode; info: ReactNode }) {
  return (
    <div id="intercepting-album-outer-layout">
      <div id="intercepted-album-outer-children">{props.children}</div>
      <div id="intercepted-album-outer-info">{props.info}</div>
    </div>
  );
}
