"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

export async function echo(value: string) {
  return value;
}

export async function reject() {
  throw new Error("intentional test error");
}

export async function revalidate() {
  revalidatePath("/nextjs-compat/action-queue", "layout");
  return "revalidated";
}

export async function redirectToDest() {
  redirect("/nextjs-compat/action-queue/dest");
}

export async function redirectExternal() {
  redirect("https://external.invalid/landing");
}

export async function revalidateAndRedirect() {
  revalidatePath("/nextjs-compat/action-queue", "layout");
  redirect("/nextjs-compat/action-queue/dest");
}

export async function revalidateAndRedirectExternal() {
  revalidatePath("/nextjs-compat/action-queue", "layout");
  redirect("https://external.invalid/landing");
}
