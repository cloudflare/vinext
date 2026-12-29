import type { ReactNode } from "react";

export default function Layout(props: { children?: ReactNode; outer: ReactNode }) {
  return (
    <div id="intercepting-album-layout">
      <div id="intercepted-album-children">{props.children}</div>
      <div id="intercepted-album-outer">{props.outer}</div>
    </div>
  );
}
