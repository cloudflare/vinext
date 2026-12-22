"use client";

import { io } from "next/cache";
import { use } from "react";

export function AfterIO() {
  use(io());
  return <span id="after-io">after io</span>;
}
