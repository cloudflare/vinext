import type { ReactNode } from "react";

export default function Layout(props: { children?: ReactNode; info: ReactNode; extra: ReactNode }) {
  return (
    <div id="intercepting-photo-layout">
      <div id="intercepted-photo-children">{props.children}</div>
      <div id="intercepted-photo-info">{props.info}</div>
      <div id="intercepted-photo-extra">{props.extra}</div>
    </div>
  );
}
