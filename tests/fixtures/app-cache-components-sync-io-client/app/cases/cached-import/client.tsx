"use client";

import { use } from "react";

// Started when this module loads, before any render reads it.
const slow = import("./slow");

export function CachedImport() {
  return <div id="cached-import">{use(slow).label}</div>;
}
