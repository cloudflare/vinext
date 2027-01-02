/**
 * Which Cache Components routes may block instead of producing a static shell.
 *
 * Ported from Next.js: packages/next/src/server/app-render/instant-validation/instant-config.tsx
 * (`isPageAllowedToBlock`), as exercised by
 * test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
 */
import { describe, expect, it } from "vite-plus/test";
import { isAppPageAllowedToBlock } from "../packages/vinext/src/server/app-page-instant-config.js";

const segment = (instant?: unknown) => (instant === undefined ? {} : { instant });

describe("isAppPageAllowedToBlock", () => {
  it("requires a static shell when no segment configures instant", () => {
    expect(isAppPageAllowedToBlock({ layouts: [segment()], page: segment() })).toBe(false);
  });

  it("lets a blocking page, layout or root layout block", () => {
    expect(isAppPageAllowedToBlock({ layouts: [segment()], page: segment(false) })).toBe(true);
    expect(isAppPageAllowedToBlock({ layouts: [segment(), segment(false)], page: segment() })).toBe(
      true,
    );
    expect(isAppPageAllowedToBlock({ layouts: [segment(false)], page: segment() })).toBe(true);
  });

  it("keeps an instant layout's requirement for a blocking page below it", () => {
    expect(
      isAppPageAllowedToBlock({ layouts: [segment(), segment(true)], page: segment(false) }),
    ).toBe(false);
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment(), segment({ prefetch: "static" })],
        page: segment(false),
      }),
    ).toBe(false);
  });

  it("lets a blocking parallel branch block the route", () => {
    const route = (slotPage: object) => ({
      layouts: [segment(), segment()],
      page: segment(),
      slots: { modal: { layoutIndex: 1, page: slotPage } },
    });
    expect(isAppPageAllowedToBlock(route(segment(false)))).toBe(true);
    expect(isAppPageAllowedToBlock(route(segment(true)))).toBe(false);
    // An instant layout above the slot decides before the slot is reached.
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment(true), segment()],
        page: segment(),
        slots: { modal: { layoutIndex: 1, page: segment(false) } },
      }),
    ).toBe(false);
    // A matched slot's own layout decides before its page.
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment()],
        page: segment(),
        slots: { modal: { layoutIndex: 0, layout: segment(true), page: segment(false) } },
      }),
    ).toBe(false);
    // An unmatched slot renders its default without the slot's layouts, so
    // only the default decides.
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment()],
        page: segment(),
        slots: { modal: { layoutIndex: 0, layout: segment(false), default: segment() } },
      }),
    ).toBe(false);
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment()],
        page: segment(),
        slots: {
          modal: {
            layoutIndex: 0,
            layout: segment(true),
            configLayouts: [segment(true)],
            default: segment(false),
          },
        },
      }),
    ).toBe(true);
    // A slot's default stands in for its page.
    expect(
      isAppPageAllowedToBlock({
        layouts: [segment()],
        page: segment(),
        slots: { modal: { layoutIndex: 0, default: segment(false) } },
      }),
    ).toBe(true);
  });
});
