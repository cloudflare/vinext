import type { ReactNode } from "react";
import dynamic from "next/dynamic";
import SharedLayoutStyles from "./shared-layout-styles";
import server from "./server.module.css";
import Inner from "./inner";

const DynamicLayoutComponent = dynamic(() => import("./dynamic-layout-component"));

export default function DynamicCssPageLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SharedLayoutStyles />
      <DynamicLayoutComponent />
      <p id="dynamic-css-server" className={`dynamic-css-global ${server.class}`}>
        Hello Server
      </p>
      <Inner />
      {children}
    </>
  );
}
