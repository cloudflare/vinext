import { runtime } from "./runtime-label";

export default function Page() {
  return <p>Runs on {runtime === "edge" ? "a label only" : "Node.js"}</p>;
}
