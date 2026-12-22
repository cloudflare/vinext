import { notFound } from "next/navigation";

// No segment config; caught by the default root not-found boundary.
export default function Page() {
  notFound();
}
