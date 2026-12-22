/**
 * The tags a Server Action that redirects forwards to its redirect target,
 * which it dispatches in this process. Next.js sends them as a header with its
 * internal fetch of the target, authenticated with the preview mode id
 * (`NEXT_CACHE_REVALIDATED_TAGS_HEADER` in action-handler.ts). Keyed by the
 * target's Request instead, only server code can attach them, so a client
 * can't forge them. A WeakMap shared across duplicated modules.
 */
const FORWARDED_TAGS_KEY = Symbol.for("vinext.forwardedRevalidatedTags");
const globalState = globalThis as unknown as Record<PropertyKey, unknown>;
const forwardedRevalidatedTags = (globalState[FORWARDED_TAGS_KEY] ??= new WeakMap<
  Request,
  readonly string[]
>()) as WeakMap<Request, readonly string[]>;

/** Forward `tags` to the redirect target `request` a Server Action dispatches. */
export function forwardRevalidatedTags(request: Request, tags: readonly string[]): void {
  if (tags.length > 0) forwardedRevalidatedTags.set(request, tags);
}

/**
 * The tags a Server Action forwarded to `request`, for its request context's
 * `previouslyRevalidatedTags`.
 */
export function getForwardedRevalidatedTags(request: Request): readonly string[] {
  return forwardedRevalidatedTags.get(request) ?? [];
}
