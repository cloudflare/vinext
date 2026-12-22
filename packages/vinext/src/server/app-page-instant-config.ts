type InstantConfigModule = { instant?: unknown } | null | undefined;

type InstantConfigSlot = {
  configLayouts?: readonly InstantConfigModule[] | null;
  default?: InstantConfigModule;
  layout?: InstantConfigModule;
  layoutIndex?: number;
  page?: InstantConfigModule;
};

type InstantConfigRoute = {
  layouts: readonly InstantConfigModule[];
  page?: InstantConfigModule;
  slots?: Readonly<Record<string, InstantConfigSlot>>;
};

/** The segment's own decision: true when it allows blocking, false when it requires a shell. */
function readInstantDecision(mod: InstantConfigModule): boolean | undefined {
  const instant = mod?.instant;
  if (instant === undefined) return undefined;
  return instant === false;
}

function isSlotAllowedToBlock(slot: InstantConfigSlot): boolean {
  const seen = new Set<InstantConfigModule>();
  for (const mod of [slot.layout, ...(slot.configLayouts ?? []), slot.page ?? slot.default]) {
    if (!mod || seen.has(mod)) continue;
    seen.add(mod);
    const decision = readInstantDecision(mod);
    if (decision !== undefined) return decision;
  }
  return false;
}

/**
 * Whether a Cache Components route may block on uncached or runtime data
 * outside `<Suspense>` instead of producing a static shell. Walking from the
 * root down, the first segment that exports `instant` decides: `false` allows
 * blocking, anything else requires a static shell, so an `instant = true`
 * layout keeps the requirement for a page below it that sets `instant = false`.
 * A parallel branch that allows blocking lets the route block.
 *
 * Ported from Next.js: packages/next/src/server/app-render/instant-validation/instant-config.tsx
 * (`isPageAllowedToBlock`)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/instant-validation/instant-config.tsx
 */
export function isAppPageAllowedToBlock(route: InstantConfigRoute): boolean {
  const slots = Object.values(route.slots ?? {});
  for (const [index, layout] of route.layouts.entries()) {
    const decision = readInstantDecision(layout);
    if (decision !== undefined) return decision;
    for (const slot of slots) {
      if (slot.layoutIndex === index && isSlotAllowedToBlock(slot)) return true;
    }
  }
  return readInstantDecision(route.page) === true;
}
