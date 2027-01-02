import { notFound } from "next/navigation";

// The selected branch: `children` defines no head data.
export function generateMetadata() {
  notFound();
}

export default function Page() {
  return <div>slot child</div>;
}
