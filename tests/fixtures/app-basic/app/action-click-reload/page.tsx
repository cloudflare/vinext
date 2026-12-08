// Issue #1487: a fire-and-forget Server Action followed at once by a reload
// (Next.js's app-static "updateTag … from server action" test) must still
// reach the server.
import { RecordButton } from "./button";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ key?: string }>;
}) {
  const { key = "default" } = await searchParams;
  return <RecordButton callKey={key} />;
}
