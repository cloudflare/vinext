"use client";

import text from "../api/data.txt" with { type: "text" };
import bytes from "../api/data.bin" with { type: "bytes" };

export function TextView() {
  return (
    <>
      <p id="client-text">{text}</p>
      <p id="client-bytes">{bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : ""}</p>
    </>
  );
}
