"use client";

import { io } from "next/cache";
import dynamic from "next/dynamic";

export const LazyAfterIO = dynamic(async () => {
  await io();
  return import("./lazy");
});
