import { KB } from "./k-b";
import "./k-a.css";

// k-a and k-b import each other. k-a, the next/dynamic target, runs k-b (and
// k-b.css) before k-a.css, so k-a.css wins.
export const kLabel = "Hello K";

export default function KA() {
  return <KB />;
}
