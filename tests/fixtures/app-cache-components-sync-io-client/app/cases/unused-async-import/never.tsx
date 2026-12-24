"use client";

// The module never finishes evaluating.
await new Promise(() => {});

export const never = true;
