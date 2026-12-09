import { describe, expect, it } from "vite-plus/test";
import {
  formatNextBuildError,
  reportNextBuildError,
} from "../packages/vinext/src/build/build-error-report.js";
import {
  IncompatibleParallelRouteSlotsError,
  MissingCanonicalInterceptionRoutesError,
  UnmatchedAppPagesError,
} from "../packages/vinext/src/routing/strict-route-matching.js";
import { combineStrictRouteMatchingErrors } from "../packages/vinext/src/routing/strict-route-matching-check.js";

// Next.js's tests read strict route matching errors back from `next build`'s
// output and snapshot them, so the message has to reach the CLI unindented.
// Vite 8.4.2's CLI indents an error a plugin throws by two spaces
// (`logStartupError`), so vinext prints it itself and throws a short error.

/** The slice of CLI output Next.js's tests snapshot, as they extract it. */
function extract(output: string, start: string, finalLine: string): string {
  const from = output.indexOf(start);
  const end = output.indexOf(finalLine, from);
  expect(from).not.toBe(-1);
  expect(end).not.toBe(-1);
  return output.slice(from, end + finalLine.length);
}

function report(error: Error): { printed: string; thrown: Error } {
  let printed = "";
  const thrown = reportNextBuildError(error, (text) => {
    printed += text;
  });
  return { printed, thrown };
}

describe("reportNextBuildError", () => {
  // Ported from Next.js: test/e2e/app-dir/canonical-interception-routes/canonical-interception-routes.test.ts
  it("prints a missing canonical interception route unindented, as next build does", () => {
    const { printed } = report(
      new MissingCanonicalInterceptionRoutesError([
        { interceptionRoute: "/(.)missing/[id]", canonicalRoute: "/missing/[id]" },
      ]),
    );
    expect(
      extract(
        printed,
        "The following interception routes do not have a canonical route:",
        "Every interception route must have a matching non-interception route so the URL can be loaded directly or refreshed.",
      ),
    ).toBe(
      "The following interception routes do not have a canonical route:\n" +
        "- /(.)missing/[id] (expected /missing/[id])\n" +
        "\n" +
        "Every interception route must have a matching non-interception route so the URL can be loaded directly or refreshed.",
    );
    expect(printed).toContain(
      "> Build error occurred\nMissingCanonicalInterceptionRoutesError: The following",
    );
  });

  // Ported from Next.js: test/e2e/app-dir/incompatible-parallel-route-slots/incompatible-parallel-route-slots.test.ts
  it("prints incompatible parallel route slots unindented", () => {
    const { printed } = report(
      new IncompatibleParallelRouteSlotsError([
        { layoutFile: "app/layout.tsx", route: "/bar", missingSlots: ["@left"] },
        { layoutFile: "app/layout.tsx", route: "/foo", missingSlots: ["@right"] },
      ]),
    );
    expect(
      extract(
        printed,
        "The following layouts have parallel route slots that cannot render the same URLs:",
        "Every URL matched by one slot must have a matching page or default.tsx in every sibling slot.",
      ),
    ).toBe(
      "The following layouts have parallel route slots that cannot render the same URLs:\n" +
        "app/layout.tsx\n" +
        "- /bar is missing a matching page or default.tsx in @left\n" +
        "- /foo is missing a matching page or default.tsx in @right\n" +
        "\n" +
        "Every URL matched by one slot must have a matching page or default.tsx in every sibling slot.",
    );
  });

  // Ported from Next.js: test/e2e/app-dir/unmatched-app-pages/unmatched-app-pages.test.ts
  it("prints unmatched app pages unindented", () => {
    const { printed } = report(
      new UnmatchedAppPagesError([
        "app/(pruning-group)/grouped/[...slug]/page.tsx",
        "app/declared-children/@panel/details/page.tsx",
      ]),
    );
    expect(printed).toContain(
      "The following page files do not match any complete route:\n" +
        "- app/(pruning-group)/grouped/[...slug]/page.tsx\n" +
        "- app/declared-children/@panel/details/page.tsx\n",
    );
    expect(printed).not.toMatch(/^ +- app\//m);
  });

  it("prints several errors joined, as Next.js throws them together", () => {
    const combined = combineStrictRouteMatchingErrors([
      new MissingCanonicalInterceptionRoutesError([
        { interceptionRoute: "/(.)a", canonicalRoute: "/a" },
      ]),
      new UnmatchedAppPagesError(["app/@x/b/page.tsx"]),
    ])!;
    const { printed } = report(combined);
    expect(printed).toContain("- /(.)a (expected /a)\n");
    expect(printed).toContain("- app/@x/b/page.tsx\n");
  });

  it("throws a one-line error that doesn't repeat the printed message", () => {
    const error = new UnmatchedAppPagesError(["app/@x/b/page.tsx"]);
    const { thrown } = report(error);
    expect(thrown.message).toBe("Build failed with UnmatchedAppPagesError, reported above.");
    expect(thrown.message).not.toContain("\n");
    expect(thrown.message).not.toContain("app/@x/b/page.tsx");
  });

  it("formats the error with next build's header", () => {
    const error = new Error("first line\nsecond line");
    expect(formatNextBuildError(error)).toBe(
      "> Build error occurred\nError: first line\nsecond line",
    );
  });
});
