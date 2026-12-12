"use server";

import { redirect } from "next/navigation";

export async function goToProduct() {
  redirect("/action-redirect-params/products/123");
}

export async function goToStaticPage() {
  redirect("/action-redirect-params/done");
}
