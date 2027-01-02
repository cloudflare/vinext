"use client";

export function Time() {
  return (
    <p id="time" suppressHydrationWarning>
      {new Date().toISOString()}
    </p>
  );
}
