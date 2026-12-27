import { useRef } from "react";

export default function Page() {
  const ref = useRef("split-react-ok");
  return <div id="counter">{ref.current}</div>;
}
