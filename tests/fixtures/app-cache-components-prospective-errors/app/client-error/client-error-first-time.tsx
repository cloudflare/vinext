"use client";

let didError = false;

export function ClientErrorFirstTime() {
  if (!didError) {
    didError = true;
    throw new Error("BOOM (client Error)");
  }
  return null;
}
