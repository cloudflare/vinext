"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export const label = "cached import content";
