// Mirrors @react-email/render 2.x: it loads react-dom/server lazily and
// renders the email with renderToReadableStream.
import { jsx } from "react/jsx-runtime";

export async function render(node) {
  const reactDOMServer = await import("react-dom/server").then((m) =>
    "default" in m ? m.default : m,
  );
  const stream = await reactDOMServer.renderToReadableStream(node);
  await stream.allReady;
  return await new Response(stream).text();
}

// Prerenders with react-dom/static, which the RSC environment resolves the
// same way as react-dom/server.
export async function prerender(node) {
  const reactDOMStatic = await import("react-dom/static").then((m) =>
    "default" in m ? m.default : m,
  );
  const { prelude } = await reactDOMStatic.prerender(node);
  return await new Response(prelude).text();
}

export function Email({ name }) {
  return jsx("p", { children: `Hello ${name}` });
}

// Renders and prerenders through the explicit edge and browser builds, which
// the RSC environment resolves like the bare entries.
export async function renderWithExplicitBuilds(node) {
  const builds = [
    await import("react-dom/server.edge"),
    await import("react-dom/server.browser"),
    await import("react-dom/static.edge"),
    await import("react-dom/static.browser"),
  ].map((m) => ("default" in m ? m.default : m));
  const html = [];
  for (const build of builds.slice(0, 2)) {
    const stream = await build.renderToReadableStream(node);
    await stream.allReady;
    html.push(await new Response(stream).text());
  }
  for (const build of builds.slice(2)) {
    const { prelude } = await build.prerender(node);
    html.push(await new Response(prelude).text());
  }
  return html.join("");
}
