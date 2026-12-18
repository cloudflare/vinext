"use client";

export const loadComponent = () => import("./component");
export const loadWidget = (name: string) => import(`./widgets/${name}.tsx`);
