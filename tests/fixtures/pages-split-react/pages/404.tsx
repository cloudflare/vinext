import { useRef } from "react";

export default function NotFound() {
  const ref = useRef("split-react-404-ok");
  return <div id="not-found">{ref.current}</div>;
}
