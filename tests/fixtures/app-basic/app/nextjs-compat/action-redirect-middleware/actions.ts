"use server";

import { permanentRedirect, redirect } from "next/navigation";

/**
 * Redirects to `/admin`, which this fixture's middleware blocks with a 403.
 * A redirecting action renders its target inline, so the target's middleware
 * has to run before that render or the blocked page's payload leaks into the
 * action response.
 */
export async function redirectToBlockedPath(): Promise<void> {
  redirect("/admin");
}

/**
 * Percent-encoded alias of the same blocked path. `%69` is an unreserved `i`,
 * so the target is canonicalized to `/admin` and middleware blocks it.
 */
export async function redirectToEncodedBlockedPath(): Promise<void> {
  redirect("/adm%69n");
}

export async function redirectToMiddlewareRewrite(): Promise<void> {
  redirect("/middleware-rewrite");
}

export async function redirectToConfigRewrite(): Promise<void> {
  redirect("/config-rewrite");
}

export async function redirectToMiddlewareRedirect(): Promise<void> {
  redirect("/middleware-redirect");
}

export async function redirectToConfigRedirect(): Promise<void> {
  redirect("/redirect-test-config");
}

export async function redirectToAbout(): Promise<void> {
  redirect("/about");
}

export async function redirectToPagesRoute(): Promise<void> {
  redirect("/old-school");
}

export async function permanentRedirectToAbout(): Promise<void> {
  permanentRedirect("/about");
}

export async function redirectToExternal(): Promise<void> {
  redirect("https://example.com/destination");
}
