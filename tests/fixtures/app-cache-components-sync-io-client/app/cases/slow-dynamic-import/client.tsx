"use client";

import dynamic from "next/dynamic";

export const SlowLazy = dynamic(() => import("./lazy"));
