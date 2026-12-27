import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createBuilder } from "vite";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";
import { waitForAppRouterHydration } from "../helpers";

// A production build with Rolldown's strictExecutionOrder on the client, which
// `codeSplitting.experimentalInlineCommonChunks` also turns on. The page's
// client component lazy-loads a module that imports back from it, so the chunk
// holding the component and the module that registers its client reference is
// one other chunks import from. That chunk doesn't run the registering module
// as it loads: only the bundler's own import call sites do.
const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-strict-execution-order");

let fixtureRoot = "";
let server: ChildProductionServer | undefined;
let baseUrl = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  fixtureRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "vinext-strict-execution-order-e2e-")),
  );
  await fs.cp(FIXTURE_DIR, fixtureRoot, { recursive: true });
  await fs.symlink(
    path.resolve(process.cwd(), "node_modules"),
    path.join(fixtureRoot, "node_modules"),
    "junction",
  );

  const vinext = (await import("../../../packages/vinext/src/index.js")).default;
  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    plugins: [vinext({ appDir: fixtureRoot })],
    environments: {
      client: {
        build: { rolldownOptions: { output: { strictExecutionOrder: true } } },
      },
    },
    logLevel: "silent",
  });
  await builder.buildApp();

  server = await startChildProductionServer(fixtureRoot);
  baseUrl = `http://127.0.0.1:${server.port}`;
});

test.afterAll(async () => {
  if (server) await stopChildProductionServer(server);
  if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
});

test("hydrates a client reference whose chunk other chunks import", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${baseUrl}/`);
  await waitForAppRouterHydration(page);

  const counter = page.getByTestId("counter");
  await expect(counter).toHaveText("count 0");
  await counter.click();
  await expect(counter).toHaveText("count 1");
  await expect(page.getByTestId("details")).toHaveText("details for count");
  expect(errors).toEqual([]);
});
