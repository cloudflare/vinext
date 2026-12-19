import { ReactNode } from "react";
import "./i-layout.css";

// /i's layout is ready at once and its page later, so a navigation to /i
// renders the layout before the navigation commits.
export default function ILayout({ children }: { children: ReactNode }) {
  return <section id="i-layout">{children}</section>;
}
