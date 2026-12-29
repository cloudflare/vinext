import { redirect } from "next/navigation";

export function GET() {
  redirect("/routes/static-string-sync");
}
