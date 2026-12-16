import { notFound } from "next/navigation";

// @alpha is unmatched here too, so the not-found head leaves its layout out.
export default function UnmatchedSlotMetadataMissingPage() {
  notFound();
}
