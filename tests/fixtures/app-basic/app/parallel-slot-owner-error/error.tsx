"use client";

export default function ParallelSlotOwnerError({ error }: { error: Error }) {
  return <p data-testid="owner-error-boundary">Owner error: {error.message}</p>;
}
