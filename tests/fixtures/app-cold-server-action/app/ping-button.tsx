"use client";

// Only this client module imports the action, so the RSC environment has not
// transformed lib/actions.ts until something asks for it.
import { ping } from "../lib/actions";

export function PingButton() {
  return <button onClick={() => void ping("click")}>ping</button>;
}
