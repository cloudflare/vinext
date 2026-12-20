import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  createStreamedClientReferences,
  renderStreamedStylesheets,
  runWithStreamedClientReferences,
  wrapClientReferenceRequire,
} from "../packages/vinext/src/server/app-streamed-client-references.js";
import { createTickBufferedTransform } from "../packages/vinext/src/server/app-ssr-stream.js";

type OnClientReference = (reference: { id: string; deps: { js: string[]; css: string[] } }) => void;

const plugin = vi.hoisted(() => ({ onClientReference: null as OnClientReference | null }));

vi.mock("@vitejs/plugin-rsc/ssr", () => ({
  setOnClientReference(callback: OnClientReference) {
    plugin.onClientReference = callback;
  },
}));
// Outside a React render, ReactDOM's resource hints have nowhere to go.
vi.mock("react-dom", () => ({ preinit: vi.fn(), preloadModule: vi.fn() }));

type ClientRequire = (id: string) => Promise<Record<string, unknown>>;

const clientRequire = (): ClientRequire =>
  (globalThis as unknown as { __vite_rsc_client_require__: ClientRequire })
    .__vite_rsc_client_require__;

beforeAll(() => {
  (
    globalThis as unknown as { __vite_rsc_client_require__: ClientRequire }
  ).__vite_rsc_client_require__ = async () => ({ default: () => null });
  wrapClientReferenceRequire(new Set(), () => undefined);
  plugin.onClientReference!({ id: "streamed", deps: { js: [], css: ["/assets/streamed.css"] } });
  plugin.onClientReference!({ id: "after", deps: { js: [], css: ["/assets/after.css"] } });
});

// A route whose streamed reference comes before one the render reads plainly,
// so reading `after` links `streamed`'s stylesheets first.
function createRender() {
  return createStreamedClientReferences(
    {
      references: ["streamed", "after"],
      streamed: ["streamed"],
      linked: [],
      linkedElements: new Map(),
    },
    undefined,
    "",
  );
}

// The render reads `after`, as the Flight client does when it reaches the row
// naming it.
async function readAfter(render: ReturnType<typeof createRender>): Promise<void> {
  await runWithStreamedClientReferences(render, async () => {
    const mod = await clientRequire()("after");
    void mod.default;
  });
}

const stylesheetLinks = (html: string): string[] =>
  Array.from(html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g), (match) => match[1]!);

describe("renderStreamedStylesheets", () => {
  it("links a streamed reference's stylesheets read after React wrote the head", async () => {
    const render = createRender();
    // The stream splices the head links in a task after React writes its
    // head. A read in between counts the stylesheets as linked, but React can
    // only preload them by then.
    await readAfter(render);
    const head =
      '<head><meta charset="utf-8"/>' +
      '<link rel="preload" href="/assets/streamed.css" as="style"/></head>';

    expect(stylesheetLinks(renderStreamedStylesheets(render, head))).toEqual([
      "/assets/streamed.css",
    ]);
  });

  it("leaves out the stylesheets the head links already", async () => {
    const render = createRender();
    await readAfter(render);
    const head =
      '<head><link rel="stylesheet" href="/assets/streamed.css" data-precedence="vite-rsc/client-reference"/></head>';

    expect(renderStreamedStylesheets(render, head)).toBe("");
  });

  it("counts a stylesheet the inline CSS rewrite turned into a style tag as linked", async () => {
    const render = createRender();
    await readAfter(render);
    const head =
      '<head><style data-vinext-inline-css data-precedence="vite-rsc/client-reference" data-href="/assets/streamed.css">a{}</style></head>';

    expect(renderStreamedStylesheets(render, head)).toBe("");
  });

  it("doesn't count a stylesheet link inside a head script as linked", async () => {
    const render = createRender();
    await readAfter(render);
    const head =
      '<head><script>document.write(\'<link rel="stylesheet" href="/assets/streamed.css">\')</script></head>';

    expect(stylesheetLinks(renderStreamedStylesheets(render, head))).toEqual([
      "/assets/streamed.css",
    ]);
  });

  it("links the stylesheets of a reference the render hasn't read without the head", () => {
    const render = createRender();

    expect(stylesheetLinks(renderStreamedStylesheets(render))).toEqual(["/assets/streamed.css"]);
  });
});

describe("createTickBufferedTransform head insertion", () => {
  it("gets the head HTML written ahead of it, across batches", async () => {
    const heads: (string | undefined)[] = [];
    const transform = createTickBufferedTransform(
      {
        flush: () => null,
        finalize: async () => new Uint8Array(),
        getRawBuffer: async () => new ArrayBuffer(0),
      },
      (headHtml) => {
        heads.push(headHtml);
        return "<meta data-injected/>";
      },
      "",
    );
    const writer = transform.writable.getWriter();
    const out = new Response(transform.readable).text();
    const encoder = new TextEncoder();
    await writer.write(
      encoder.encode('<!DOCTYPE html><html><head><link rel="stylesheet" href="/a.css"/>'),
    );
    // A task between batches, as React Fizz's writes have.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writer.write(
      encoder.encode('<link rel="stylesheet" href="/b.css"/></head><body></body></html>'),
    );
    await writer.close();

    expect(await out).toContain(
      '<link rel="stylesheet" href="/b.css"/><meta data-injected/></head>',
    );
    // The end of the stream reads the insertion again, without a head.
    expect(heads).toEqual([
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="/a.css"/><link rel="stylesheet" href="/b.css"/>',
      undefined,
    ]);
  });
});
