"use client";

import dynamic from "next/dynamic";

const loadSlow = () => import("./slow");

export const BoundLazy = dynamic(loadSlow);
