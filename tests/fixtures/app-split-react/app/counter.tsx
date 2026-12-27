"use client";

import { useRef } from "react";

export default function Counter() {
  const ref = useRef("split-react-ok");
  return <div id="counter">{ref.current}</div>;
}
