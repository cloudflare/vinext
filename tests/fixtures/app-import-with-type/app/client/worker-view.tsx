"use client";

import { useEffect, useState } from "react";

export function WorkerView() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    const worker = new Worker(new URL("./text-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<{ text: string; bytes: string }>) =>
      setMessage(`${event.data.text}|${event.data.bytes}`);
    return () => worker.terminate();
  }, []);
  return <p id="worker-text">{message}</p>;
}
