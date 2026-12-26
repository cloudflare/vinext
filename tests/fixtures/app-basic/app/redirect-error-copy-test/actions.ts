"use server";

import { redirect } from "next/navigation";
import { safeCall } from "./safe-call";

export async function safeRedirectAction() {
  return safeCall(async () => redirect("/about"));
}
