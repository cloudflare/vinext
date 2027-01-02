"use client";

import dynamic from "next/dynamic";

export const Lazy = dynamic<{ label: string }>(() => import("./lazy"));
