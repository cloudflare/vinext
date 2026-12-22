"use client";

// Ported from Next.js: test/e2e/app-dir/client-reference-side-effects/app/client-sideeffect-reexport.ts
// @ts-expect-error -- test global
if (typeof window !== "undefined") window.client_sideeffect_reexport = true;

export { Component } from "./client";
