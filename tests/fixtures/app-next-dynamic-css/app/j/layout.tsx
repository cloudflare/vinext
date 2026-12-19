import { ReactNode } from "react";
import "./j-global.css";
import server from "./j-server.module.css";
import JInner from "./j-inner";

// /j's page calls notFound(), so this layout renders around the not-found
// fallback, with a next/dynamic component that also imports j-global.css.
export default function JLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <p id="j-server" className={`j-global ${server.class}`}>
        Hello J server
      </p>
      <JInner />
      {children}
    </>
  );
}
