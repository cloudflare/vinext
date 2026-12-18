import DynamicShared from "./dynamic-shared";

// /b gets shared.css only through a next/dynamic client import.
export default function BPage() {
  return <DynamicShared />;
}
