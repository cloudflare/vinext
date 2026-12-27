"use client";

// A segment error boundary, as most apps have; it doesn't render here.
export default function AboutError() {
  return <p data-testid="about-error">about failed</p>;
}
