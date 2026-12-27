"use client";

import { useState } from "react";
import getDefaultMessage, { getRenamedMessage } from "./cached";

export function ClientImportedCacheCaller() {
  const [message, setMessage] = useState("");
  return (
    <div>
      <button id="call-renamed" onClick={() => void getRenamedMessage("a").then(setMessage)}>
        Call renamed cache function
      </button>
      <button id="call-default" onClick={() => void getDefaultMessage("b").then(setMessage)}>
        Call default cache function
      </button>
      <output id="client-imported-cache-result">{message}</output>
    </div>
  );
}
