"use client";
import { useState } from "react";
import { save } from "./actions";

export function Save() {
  const [said, setSaid] = useState("");
  return (
    <>
      <button onClick={() => save().then(setSaid, (e: Error) => setSaid(`error: ${e.name}`))}>
        Save
      </button>
      <output>{said}</output>
    </>
  );
}
