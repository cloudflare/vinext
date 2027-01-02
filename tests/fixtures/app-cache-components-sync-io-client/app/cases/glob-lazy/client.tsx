"use client";

import { lazy, type ComponentType } from "react";

const modules = import.meta.glob<{ default: ComponentType }>("./slow.tsx");

export const GlobLazy = lazy(() => modules["./slow.tsx"]!());
