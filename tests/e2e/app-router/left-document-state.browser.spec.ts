import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { linkFixtureNodeModules, waitForAppRouterHydration } from "../helpers";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";

const FILES = {
  "package.json": `${JSON.stringify({ type: "module", dependencies: {} }, null, 2)}\n`,
  "app/layout.tsx": `import type { ReactNode } from "react";
import Link from "next/link";
import { Pathname } from "./pathname";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <Link id="to-third" href="/third">Third</Link>
        <Pathname />
        {children}
      </body>
    </html>
  );
}
`,
  "app/pathname.tsx": `"use client";
import { usePathname } from "next/navigation";

export function Pathname() {
  return <p id="pathname">{usePathname()}</p>;
}
`,
  // Publishes to React through an external store after each request, as data
  // libraries do, so React renders in a microtask of the settled request.
  "app/feed.tsx": `"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useSyncExternalStore } from "react";

let version = 0;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

async function poll() {
  for (;;) {
    await fetch("/api/feed").then((response) => response.text()).catch(() => {});
    version++;
    for (const listener of listeners) listener();
  }
}

function Entry({ id }: { id: number }) {
  // The bare document is this script's own, window already the next page's.
  if (typeof window !== "undefined" && window.document !== document) {
    Reflect.set(window, "__leftDocumentRendered", true);
  }
  const pathname = usePathname();
  const router = useRouter();
  return (
    <li>
      <Link href="/third" prefetch={false} onMouseEnter={() => router.prefetch("/third")}>
        {pathname} {id}
      </Link>
    </li>
  );
}

export function Feed() {
  const current = useSyncExternalStore(subscribe, () => version, () => 0);
  useEffect(() => void poll(), []);
  return (
    <ul>
      {Array.from({ length: 200 }, (_, id) => <Entry key={\`\${current}-\${id}\`} id={id} />)}
    </ul>
  );
}
`,
  "app/api/feed/route.ts": `export const dynamic = "force-dynamic";

export async function GET() {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return new Response("ok");
}
`,
  "app/first/page.tsx": `import { Feed } from "../feed";

export default function Page() {
  return <Feed />;
}
`,
  "app/second/page.tsx": `export const dynamic = "force-dynamic";

export default async function Page() {
  await new Promise((resolve) => setTimeout(resolve, 40));
  return <h1>Second page</h1>;
}
`,
  "app/third/page.tsx": `export default function Page() {
  return <h1>Third page</h1>;
}
`,
  "vite.config.ts": `import { defineConfig } from "vite";
import vinext from ${JSON.stringify(
    pathToFileURL(path.resolve(process.cwd(), "packages/vinext/src/index.ts")).href,
  )};

export default defineConfig({
  plugins: [vinext({ appDir: import.meta.dirname })],
});
`,
};

async function buildFixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-left-document-"));
  for (const [file, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  await linkFixtureNodeModules(root);

  const { createBuilder } = await import("vite");
  const builder = await createBuilder({
    root,
    configFile: path.join(root, "vite.config.ts"),
    logLevel: "silent",
  });
  await builder.buildApp();
  return root;
}

test.setTimeout(90_000);

// WebKit still settles some promises of a document after the next one has
// replaced it, and `window` then means the next document's. Next.js keeps this
// state in module scope, which no other document can reach.
test("a document that was left does not hand its router state to the next one", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "webkit", "Chromium does not render a document after it was left");

  const root = await buildFixture();
  let server: ChildProductionServer | undefined;
  try {
    server = await startChildProductionServer(root);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Leave the first page until it was seen to render once more afterwards.
    await expect(async () => {
      await page.goto(`${baseUrl}/first`);
      await page.goto(`${baseUrl}/second`);
      expect(await page.evaluate(() => Reflect.get(window, "__leftDocumentRendered"))).toBe(true);
    }).toPass({ timeout: 30_000 });
    await waitForAppRouterHydration(page);

    // What another document's scripts made is no instance of this one's Object.
    const fromLeftDocument = await page.evaluate(() =>
      [window, document].flatMap((holder) =>
        Object.getOwnPropertySymbols(holder)
          .filter((key) => {
            const value: unknown = Reflect.get(holder, key);
            return typeof value === "object" && value !== null && !(value instanceof Object);
          })
          .map((key) => key.description),
      ),
    );
    expect(fromLeftDocument).toEqual([]);

    await page.click("#to-third");
    await expect(page.locator("h1")).toHaveText("Third page");
    await expect(page.locator("#pathname")).toHaveText("/third");
  } finally {
    await page.close();
    try {
      if (server) await stopChildProductionServer(server);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});
