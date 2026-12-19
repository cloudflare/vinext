import { describe, expect, it, vi } from "vite-plus/test";
import { createHydrationCachePublication } from "../packages/vinext/src/server/app-hydration-cache-publication.js";

describe("initial hydration cache publication", () => {
  it("publishes a candidate only after the BrowserRoot commit", () => {
    const publication = createHydrationCachePublication();
    const invalidate = vi.fn();
    const publish = vi.fn(() => invalidate);

    publication.publish(publish);
    expect(publish).not.toHaveBeenCalled();

    publication.commit();
    expect(publish).toHaveBeenCalledOnce();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("publishes a late candidate after the BrowserRoot commit", () => {
    const publication = createHydrationCachePublication();
    const publish = vi.fn(() => vi.fn());

    publication.commit();
    publication.publish(publish);

    expect(publish).toHaveBeenCalledOnce();
  });

  it("publishes a candidate that finishes buffering after hydration completes", () => {
    const publication = createHydrationCachePublication();
    const publish = vi.fn(() => vi.fn());

    publication.commit();
    publication.complete();
    publication.publish(publish);

    expect(publish).toHaveBeenCalledOnce();
  });

  it("cancels an unpublished candidate when hydration fails", () => {
    const publication = createHydrationCachePublication();
    const publish = vi.fn(() => vi.fn());

    publication.publish(publish);
    publication.fail();
    publication.commit();

    expect(publish).not.toHaveBeenCalled();
  });

  it("invalidates a committed candidate when hydration fails before passive completion", () => {
    const publication = createHydrationCachePublication();
    const invalidate = vi.fn();

    publication.commit();
    publication.publish(() => invalidate);
    publication.fail();

    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("does not discard a completed hydration candidate for a later root error", () => {
    const publication = createHydrationCachePublication();
    const invalidate = vi.fn();

    publication.commit();
    publication.publish(() => invalidate);
    publication.complete();
    publication.fail();

    expect(invalidate).not.toHaveBeenCalled();
  });

  it("invalidates the exact published candidate on cleanup", () => {
    const publication = createHydrationCachePublication();
    const invalidate = vi.fn();

    publication.commit();
    publication.publish(() => invalidate);
    publication.detach();
    publication.detach();

    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("republishes the candidate when StrictMode replays the BrowserRoot effect", () => {
    const publication = createHydrationCachePublication();
    const firstInvalidate = vi.fn();
    const secondInvalidate = vi.fn();
    const publish = vi
      .fn()
      .mockReturnValueOnce(firstInvalidate)
      .mockReturnValueOnce(secondInvalidate);

    publication.commit();
    publication.publish(publish);
    publication.complete();
    // Development StrictMode: layout effect cleanup, then setup again.
    publication.detach();
    publication.commit();

    expect(publish).toHaveBeenCalledTimes(2);
    expect(firstInvalidate).toHaveBeenCalledOnce();
    expect(secondInvalidate).not.toHaveBeenCalled();

    // A completed hydration still keeps its candidate for a later root error.
    publication.fail();
    expect(secondInvalidate).not.toHaveBeenCalled();

    // A real unmount withdraws the republished candidate.
    publication.detach();
    expect(secondInvalidate).toHaveBeenCalledOnce();
  });

  it("publishes a candidate that arrives after a StrictMode replay", () => {
    const publication = createHydrationCachePublication();
    const publish = vi.fn(() => vi.fn());

    publication.commit();
    publication.detach();
    publication.commit();
    publication.publish(publish);

    expect(publish).toHaveBeenCalledOnce();
  });

  it("does not publish a candidate that arrives after the BrowserRoot unmounts", () => {
    const publication = createHydrationCachePublication();
    const publish = vi.fn(() => vi.fn());

    publication.commit();
    publication.detach();
    publication.publish(publish);

    expect(publish).not.toHaveBeenCalled();
  });
});
