"use client";

export default function NamedSlotMetadataError({ error }: { error: Error }) {
  return <p data-testid="named-slot-metadata-error">Named slot error: {error.message}</p>;
}
