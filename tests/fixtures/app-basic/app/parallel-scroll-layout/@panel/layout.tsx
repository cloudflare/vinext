import type { ReactNode } from "react";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <section>
      <div id="panel-layout" style={{ height: "150vh" }}>
        panel layout
      </div>
      {children}
    </section>
  );
}
