"use client";

import text from "../api/data.txt" with { type: "text" };
import bytes from "../api/data.bin" with { type: "bytes" };
import { useEffect, useState } from "react";

export function TextView() {
  const [dynamicText, setDynamicText] = useState("");
  useEffect(() => {
    // Turbopack drops a dynamic import()'s options, so this runs as JavaScript.
    void import("./dynamic-client.js", { with: { type: "text" } }).then(
      (mod: { default: string }) => setDynamicText(mod.default),
    );
  }, []);
  return (
    <>
      <p id="client-text">{text}</p>
      <p id="client-bytes">{bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : ""}</p>
      <p id="client-dynamic">{dynamicText}</p>
    </>
  );
}
