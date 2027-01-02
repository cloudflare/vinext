"use client";

export function Time() {
  return (
    <p>
      The time is{" "}
      <span id="time" suppressHydrationWarning>
        {/* oxlint-disable-next-line react/purity -- reading the time in render is what this page tests */}
        {new Date().toISOString()}
      </span>
    </p>
  );
}
