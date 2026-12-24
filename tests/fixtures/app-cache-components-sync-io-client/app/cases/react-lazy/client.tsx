"use client";

import { lazy } from "react";

export const SlowReactLazy = lazy(() => import("./slow"));
