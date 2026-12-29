import { describe, expect, it } from "vite-plus/test";
import { buildAppStaticParamsTags } from "../packages/vinext/src/server/implicit-tags.js";
import { runStaticParamsGeneration } from "../packages/vinext/src/server/static-params-generation.js";
import { getCurrentFetchSoftTags } from "../packages/vinext/src/shims/fetch-cache-state.js";
import {
  createRequestContext,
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
