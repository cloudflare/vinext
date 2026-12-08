/**
 * The error for an empty `generateStaticParams` result under Cache Components.
 *
 * Ported from Next.js: packages/next/src/shared/lib/errors/empty-generate-static-params-error.ts
 * (thrown from build/static-paths/app.ts:795,812).
 */

/** The export vinext's transform appends (plugins/empty-generate-static-params.ts). */
export const EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT = "__next_create_empty_gsp_error";

export const EMPTY_GENERATE_STATIC_PARAMS_MESSAGE =
  "When using Cache Components, all `generateStaticParams` functions must return at least one result. " +
  "This is to ensure that we can perform build-time validation that there is no other dynamic accesses that would cause a runtime error.\n\n" +
  "Learn more: https://nextjs.org/docs/messages/empty-generate-static-params";

/** The factory a page, layout or default module exports, when it has one. */
export function readEmptyGenerateStaticParamsErrorFactory(
  mod: unknown,
): (() => Error) | undefined {
  if (!mod || typeof mod !== "object") return undefined;
  const factory = (mod as Record<string, unknown>)[EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT];
  return typeof factory === "function" ? (factory as () => Error) : undefined;
}

/**
 * Throws the factory's error, whose stack is anchored at the user's
 * `generateStaticParams`. A module the transform couldn't read statically
 * (an `export *` re-export) has no factory, so the error is thrown here, with
 * framework frames only.
 */
export function throwEmptyGenerateStaticParamsError(createError: (() => Error) | undefined): never {
  if (createError) throw createError();
  throw new Error(EMPTY_GENERATE_STATIC_PARAMS_MESSAGE);
}
