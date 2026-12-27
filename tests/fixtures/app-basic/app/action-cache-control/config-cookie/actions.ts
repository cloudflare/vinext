"use server";

import { redirect } from "next/navigation";

export async function redirectExternally(): Promise<void> {
  redirect("https://example.com/action-redirect");
}

export async function redirectToRouteHandler(): Promise<void> {
  redirect("/api/hello");
}
