import { describe, expect, it } from "vite-plus/test";
import { buildAppStaticParamsTags } from "../packages/vinext/src/server/implicit-tags.js";
import { runStaticParamsGeneration } from "../packages/vinext/src/server/static-params-generation.js";
import { getCurrentFetchSoftTags } from "../packages/vinext/src/shims/fetch-cache-state.js";
import {
  createRequestContext,
  getRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// Next.js's generator work store carries the implicit tags of the route it
// builds paths for: `/[lang]/page` for an App page, `/[lang]/route` for a
// route handler, so `revalidatePath(path, "page")` reaches a page generator's
// fetches.
// https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/static-paths/app.ts
describe("runStaticParamsGeneration implicit tags", () => {
  const softTags = (leafKind?: "page" | "route") =>
    runWithRequestContext(createRequestContext(), () =>
      runStaticParamsGeneration(
        {},
        "/:lang",
        ["[lang]"],
        async () => getCurrentFetchSoftTags(),
        "/:lang",
        leafKind,
      ),
    );

  it("names a route handler's leaf by default", async () => {
    expect(await softTags()).toEqual(buildAppStaticParamsTags(["[lang]"], "route"));
  });

  it("names an App page's leaf", async () => {
    const tags = await softTags("page");
    expect(tags).toEqual(buildAppStaticParamsTags(["[lang]"], "page"));
    expect(tags).not.toEqual(buildAppStaticParamsTags(["[lang]"], "route"));
  });
});

// Next.js's generator work store has its own `pendingRevalidates`: a stale
// fetch entry the generator refreshes is never shared with a refresh the
// request started, which would write the request's tags instead.
describe("runStaticParamsGeneration foreground fetch refreshes", () => {
  it("gives the generator a refresh map of its own", async () => {
    const requestContext = createRequestContext();
    const requestRefreshes = requestContext.pendingForegroundFetchRefreshes;
    const generatorRefreshes = await runWithRequestContext(requestContext, () =>
      runStaticParamsGeneration(
        {},
        "/:lang",
        ["[lang]"],
        async () => getRequestContext().pendingForegroundFetchRefreshes,
        "/:lang",
        "page",
      ),
    );
    expect(generatorRefreshes).toBeInstanceOf(Map);
    expect(generatorRefreshes).not.toBe(requestRefreshes);
  });
});
