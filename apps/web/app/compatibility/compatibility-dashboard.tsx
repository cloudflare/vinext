/**
 * The /compatibility dashboard: the vinext ↔ Next.js compatibility picture
 * for one Next.js version.
 *
 * Top: a GitHub contribution-graph-style grid of test files for the most
 * recent run. Color encodes raw result and support classification.
 *
 * Below: supported-surface and overall pass rates over time.
 *
 * Data is read from the `DB` D1 binding via Drizzle. Each Next.js version
 * (compat_runs.next_ref) is its own series of runs, so the latest run and the
 * trend only ever cover the version being shown.
 */
import { LinkButton } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/ssr";
import { and, desc, eq, sql } from "drizzle-orm";
import { PUBLIC_NEXT_REF, PUBLIC_NEXT_REFS } from "@/app/lib/compat-version";
import { getDb } from "@/app/lib/db/client";
import {
  compatRuns,
  compatFileResults,
  compatSuiteMeta,
  type RouterKind,
} from "@/app/lib/db/schema";
import { CompatibilityViews } from "./compatibility-views";
import type { GridCell } from "./contribution-grid";
import type { TrendPoint, TrendSeries } from "./compatibility-line-chart";
import {
  CompatibilityVersionPanel,
  CompatibilityVersionProvider,
  CompatibilityVersionTabs,
} from "./compatibility-version";
import { bucketByRouter, bucketPassRate, bucketSupportedPassRate } from "./router-buckets";
import { getSuiteSupport, NON_SUPPORTED_SUITES } from "./suite-support";

/**
 * The `kind` discriminator on stored runs. The schema is designed to support
 * multiple kinds in the future (e.g. ecosystem, vitest), but for now the
 * page hardcodes "deploy". When a second kind is added, prefer a dedicated
 * route over a query param so the URL is explicit and ISR caching keys cleanly.
 */
const KIND = "deploy" as const;
const TREND_START = Date.parse("2026-05-15T00:00:00Z");

const CARD = "flex w-full flex-col gap-3 rounded-lg bg-kumo-base p-6 ring ring-kumo-hairline";

// Pinned-locale date formatter so the dashboard renders identically regardless
// of where (server / which browser) it's drawn. Matches the formatter used by
// the line-chart client component.
const FULL_DATETIME = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

async function loadData(
  kind: string,
  nextRef: string,
): Promise<{
  latestRun: typeof compatRuns.$inferSelect | null;
  latestFiles: GridCell[];
  trend: TrendPoint[];
  error: string | null;
}> {
  let db: ReturnType<typeof getDb>;
  try {
    db = getDb();
  } catch (e) {
    return {
      latestRun: null,
      latestFiles: [],
      trend: [],
      error: `D1 binding not available: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  try {
    return { ...(await runQueries(db, kind, nextRef)), error: null };
  } catch (e) {
    return {
      latestRun: null,
      latestFiles: [],
      trend: [],
      error: `Failed to load compatibility data: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function runQueries(
  db: ReturnType<typeof getDb>,
  kind: string,
  nextRef: string,
): Promise<{
  latestRun: typeof compatRuns.$inferSelect | null;
  latestFiles: GridCell[];
  trend: TrendPoint[];
}> {
  // The "latest run" and trend queries are independent —
  // issue them in parallel to save one D1 round-trip on every page load.
  // The file-results query depends on the latest run id, so that stays
  // sequential.
  //
  // Trend query: aggregates per-run, per-router totals via JOIN against
  // compat_suite_meta. SUM(CASE WHEN ...) gives us one row per run with
  // app/pages/both/unknown rollups in a single round-trip. SQLite is fine
  // with this shape at our scale. The "all" series sums every file row and
  // matches compat_runs.{passed,failed,...} — we derive it from the JOIN
  // anyway so all five series stay consistent with each other.
  type TrendRow = {
    run_key: string;
    created_at: number;
    all_total: number;
    all_passed: number;
    all_failed: number;
    all_skipped: number;
    all_supported_passed: number;
    all_supported_failed: number;
    app_total: number;
    app_passed: number;
    app_failed: number;
    app_skipped: number;
    app_supported_passed: number;
    app_supported_failed: number;
    pages_total: number;
    pages_passed: number;
    pages_failed: number;
    pages_skipped: number;
    pages_supported_passed: number;
    pages_supported_failed: number;
    both_total: number;
    both_passed: number;
    both_failed: number;
    both_skipped: number;
    both_supported_passed: number;
    both_supported_failed: number;
    unknown_total: number;
    unknown_passed: number;
    unknown_failed: number;
    unknown_skipped: number;
    unknown_supported_passed: number;
    unknown_supported_failed: number;
  };

  // The support policy is intentionally joined at read time. Historical
  // compat_file_results rows therefore need no migration or backfill: changing
  // a suite's policy immediately reclassifies every recorded run. Only
  // non-supported suites need rows because supported is the default.
  const outOfScopeSuites = sql.join(
    NON_SUPPORTED_SUITES.map((suite) => sql`${suite}`),
    sql.raw(", "),
  );

  const [latestRows, trendRowsDesc] = await Promise.all([
    db
      .select()
      .from(compatRuns)
      .where(and(eq(compatRuns.kind, kind), eq(compatRuns.nextRef, nextRef)))
      .orderBy(desc(compatRuns.createdAt))
      .limit(1),
    // drizzle's `.all()` over a raw SQL fragment returns `unknown[]` by
    // default — we cast through TrendRow because the column list is
    // fixed and audited here.
    //
    // Note: we select `r.created_at` alongside SUM() aggregates while
    // grouping only by `r.id`. SQLite permits this and returns the
    // correct value because `r.created_at` is functionally dependent
    // on the PK — every row in a group shares the same `r.id`, so it
    // shares the same `r.created_at`. Standard SQL (e.g. PostgreSQL
    // with default settings) rejects this; if the query is ever ported,
    // add `r.created_at` to the GROUP BY or wrap it in `MIN()`/`MAX()`.
    //
    // `supported` is computed once per row in the subquery. Joining a VALUES
    // CTE instead scans the whole CTE for every file row (millions of rows
    // read), and repeating the IN list in each SUM would exceed D1's
    // bound-parameter limit.
    db.all(sql`
      SELECT
        r.run_key AS run_key,
        r.created_at AS created_at,
        SUM(f.total)   AS all_total,
        SUM(f.passed)  AS all_passed,
        SUM(f.failed)  AS all_failed,
        SUM(f.skipped) AS all_skipped,
        SUM(CASE WHEN f.supported THEN f.passed ELSE 0 END) AS all_supported_passed,
        SUM(CASE WHEN f.supported THEN f.failed ELSE 0 END) AS all_supported_failed,
        SUM(CASE WHEN m.router IN ('app','both') THEN f.total   ELSE 0 END) AS app_total,
        SUM(CASE WHEN m.router IN ('app','both') THEN f.passed  ELSE 0 END) AS app_passed,
        SUM(CASE WHEN m.router IN ('app','both') THEN f.failed  ELSE 0 END) AS app_failed,
        SUM(CASE WHEN m.router IN ('app','both') THEN f.skipped ELSE 0 END) AS app_skipped,
        SUM(CASE WHEN m.router IN ('app','both') AND f.supported THEN f.passed ELSE 0 END) AS app_supported_passed,
        SUM(CASE WHEN m.router IN ('app','both') AND f.supported THEN f.failed ELSE 0 END) AS app_supported_failed,
        SUM(CASE WHEN m.router IN ('pages','both') THEN f.total   ELSE 0 END) AS pages_total,
        SUM(CASE WHEN m.router IN ('pages','both') THEN f.passed  ELSE 0 END) AS pages_passed,
        SUM(CASE WHEN m.router IN ('pages','both') THEN f.failed  ELSE 0 END) AS pages_failed,
        SUM(CASE WHEN m.router IN ('pages','both') THEN f.skipped ELSE 0 END) AS pages_skipped,
        SUM(CASE WHEN m.router IN ('pages','both') AND f.supported THEN f.passed ELSE 0 END) AS pages_supported_passed,
        SUM(CASE WHEN m.router IN ('pages','both') AND f.supported THEN f.failed ELSE 0 END) AS pages_supported_failed,
        SUM(CASE WHEN m.router = 'both' THEN f.total   ELSE 0 END) AS both_total,
        SUM(CASE WHEN m.router = 'both' THEN f.passed  ELSE 0 END) AS both_passed,
        SUM(CASE WHEN m.router = 'both' THEN f.failed  ELSE 0 END) AS both_failed,
        SUM(CASE WHEN m.router = 'both' THEN f.skipped ELSE 0 END) AS both_skipped,
        SUM(CASE WHEN m.router = 'both' AND f.supported THEN f.passed ELSE 0 END) AS both_supported_passed,
        SUM(CASE WHEN m.router = 'both' AND f.supported THEN f.failed ELSE 0 END) AS both_supported_failed,
        SUM(CASE WHEN m.router IS NULL OR m.router = 'unknown' THEN f.total   ELSE 0 END) AS unknown_total,
        SUM(CASE WHEN m.router IS NULL OR m.router = 'unknown' THEN f.passed  ELSE 0 END) AS unknown_passed,
        SUM(CASE WHEN m.router IS NULL OR m.router = 'unknown' THEN f.failed  ELSE 0 END) AS unknown_failed,
        SUM(CASE WHEN m.router IS NULL OR m.router = 'unknown' THEN f.skipped ELSE 0 END) AS unknown_skipped,
        SUM(CASE WHEN (m.router IS NULL OR m.router = 'unknown') AND f.supported THEN f.passed ELSE 0 END) AS unknown_supported_passed,
        SUM(CASE WHEN (m.router IS NULL OR m.router = 'unknown') AND f.supported THEN f.failed ELSE 0 END) AS unknown_supported_failed
      FROM compat_runs r
      JOIN (
        SELECT run_id, suite, total, passed, failed, skipped,
          suite NOT IN (${outOfScopeSuites}) AS supported
        FROM compat_file_results
      ) f ON f.run_id = r.id
      LEFT JOIN compat_suite_meta m ON m.next_ref = r.next_ref AND m.suite = f.suite
      WHERE r.kind = ${kind} AND r.next_ref = ${nextRef} AND r.created_at >= ${TREND_START}
      GROUP BY r.id
      ORDER BY r.created_at DESC
    `) as unknown as Promise<TrendRow[]>,
  ]);

  const latestRun = latestRows[0] ?? null;

  // Result rows JOIN-ed against the suite-meta classification table.
  // Suites without a meta row (test added between classifier runs, or
  // classifier hasn't run yet on a fresh DB) render as "unknown". The
  // LEFT JOIN keeps this query a single round-trip to D1.
  const latestFiles: GridCell[] = latestRun
    ? (
        await db
          .select({
            suite: compatFileResults.suite,
            status: compatFileResults.status,
            router: compatSuiteMeta.router,
            total: compatFileResults.total,
            passed: compatFileResults.passed,
            failed: compatFileResults.failed,
            skipped: compatFileResults.skipped,
          })
          .from(compatFileResults)
          .leftJoin(
            compatSuiteMeta,
            and(
              eq(compatSuiteMeta.nextRef, nextRef),
              eq(compatSuiteMeta.suite, compatFileResults.suite),
            ),
          )
          // Unary + keeps SQLite on the run_id index; filtering kind through
          // the (kind, suite) index walks every row of that kind.
          .where(
            and(
              sql`+${compatFileResults.kind} = ${kind}`,
              eq(compatFileResults.runId, latestRun.id),
            ),
          )
          .orderBy(compatFileResults.suite)
      ).map((r) => {
        const support = getSuiteSupport(r.suite);
        return {
          suite: r.suite,
          status: r.status,
          router: (r.router ?? "unknown") as RouterKind,
          supportStatus: support.status,
          feature: support.feature,
          reason: support.reason,
          total: r.total,
          passed: r.passed,
          failed: r.failed,
          skipped: r.skipped,
        };
      })
    : [];

  // Convert the raw per-router columns into the chart's TrendPoint shape.
  // Reverse so the plot reads left=oldest → right=newest. The "all" series
  // here equals the sum of the four router slices (parity / "both" is
  // counted in both app and pages, so "all" is NOT app+pages+both+unknown
  // — it's the unique-suite total). The chart picks one series at a time.
  const trend: TrendPoint[] = trendRowsDesc
    .slice()
    .reverse()
    .map((r) => ({
      createdAt: r.created_at,
      reconstructed: r.run_key.startsWith("backfill:"),
      byRouter: {
        all: {
          total: r.all_total,
          passed: r.all_passed,
          failed: r.all_failed,
          skipped: r.all_skipped,
          supportedPassed: r.all_supported_passed,
          supportedFailed: r.all_supported_failed,
        },
        app: {
          total: r.app_total,
          passed: r.app_passed,
          failed: r.app_failed,
          skipped: r.app_skipped,
          supportedPassed: r.app_supported_passed,
          supportedFailed: r.app_supported_failed,
        },
        pages: {
          total: r.pages_total,
          passed: r.pages_passed,
          failed: r.pages_failed,
          skipped: r.pages_skipped,
          supportedPassed: r.pages_supported_passed,
          supportedFailed: r.pages_supported_failed,
        },
        both: {
          total: r.both_total,
          passed: r.both_passed,
          failed: r.both_failed,
          skipped: r.both_skipped,
          supportedPassed: r.both_supported_passed,
          supportedFailed: r.both_supported_failed,
        },
        unknown: {
          total: r.unknown_total,
          passed: r.unknown_passed,
          failed: r.unknown_failed,
          skipped: r.unknown_skipped,
          supportedPassed: r.unknown_supported_passed,
          supportedFailed: r.unknown_supported_failed,
        },
      },
    }));

  return { latestRun, latestFiles, trend };
}

/** The stats, grid and trend for one Next.js version. */
function VersionResults({
  nextRef,
  latestRun,
  latestFiles,
  trend,
  trends,
  error,
}: Awaited<ReturnType<typeof loadData>> & {
  nextRef: string;
  trends: TrendSeries[];
}) {
  const byRouter = bucketByRouter(latestFiles);
  const supportedPassRate = bucketSupportedPassRate(byRouter.all);
  const overallPassRate = bucketPassRate(byRouter.all);
  const verdicts = byRouter.all.passed + byRouter.all.failed;
  const supportedVerdicts = byRouter.all.supportedPassed + byRouter.all.supportedFailed;
  const supportedCoverage = verdicts > 0 ? (supportedVerdicts / verdicts) * 100 : 0;
  const supportedFailingFiles = latestFiles.filter(
    (file) => file.supportStatus === "supported" && file.failed > 0,
  ).length;

  return (
    <>
      <section className="mx-auto w-full max-w-6xl px-6 pb-10">
        {latestRun ? (
          <p className="text-sm text-kumo-subtle">
            Latest run:{" "}
            <span className="text-kumo-default">
              {FULL_DATETIME.format(new Date(latestRun.createdAt))}
            </span>
            {latestRun.nextRef ? (
              <>
                {" · "}Next.js{" "}
                <code className="font-mono text-kumo-default">{latestRun.nextRef}</code>
              </>
            ) : null}
            {latestRun.vinextRef ? (
              <>
                {" · "}vinext{" "}
                <code className="font-mono text-kumo-default">{latestRun.vinextRef}</code>
              </>
            ) : null}
          </p>
        ) : !error ? (
          <p className="text-sm text-kumo-subtle">
            No runs recorded for Next.js{" "}
            <code className="font-mono text-kumo-default">{nextRef}</code>.
          </p>
        ) : null}
        {!PUBLIC_NEXT_REFS.includes(nextRef) ? (
          <p className="mt-3 text-sm text-kumo-subtle">
            Showing Next.js <code className="font-mono text-kumo-default">{nextRef}</code> instead
            of the public <code className="font-mono text-kumo-default">{PUBLIC_NEXT_REF}</code>{" "}
            results.
          </p>
        ) : null}
      </section>

      {error ? (
        <section className="mx-auto w-full max-w-6xl px-6 pb-6">
          <div className="rounded-lg bg-kumo-base p-4 text-sm text-kumo-default ring ring-kumo-hairline">
            <strong>Compatibility data unavailable.</strong> {error}
          </div>
        </section>
      ) : null}

      <section className="mx-auto w-full max-w-6xl px-6 pb-10">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {supportedPassRate.toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">Supported pass rate</div>
          </div>
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {overallPassRate.toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">Overall pass rate</div>
          </div>
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {supportedCoverage.toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">Supported surface coverage</div>
          </div>
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {supportedFailingFiles}
            </div>
            <div className="text-sm text-kumo-subtle">Supported files with failures</div>
          </div>
        </div>
      </section>

      <section className="mx-auto w-full max-w-6xl px-6 pb-10">
        <div className="mb-4">
          <Text variant="heading2" as="h2">
            By router
          </Text>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {bucketSupportedPassRate(byRouter.app).toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">
              App Router supported · {bucketPassRate(byRouter.app).toFixed(1)}% overall
            </div>
          </div>
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {bucketSupportedPassRate(byRouter.pages).toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">
              Pages Router supported · {bucketPassRate(byRouter.pages).toFixed(1)}% overall
            </div>
          </div>
          <div className={CARD}>
            <div className="text-3xl font-semibold tracking-tight text-kumo-default">
              {bucketSupportedPassRate(byRouter.both).toFixed(1)}%
            </div>
            <div className="text-sm text-kumo-subtle">
              Mixed supported · {bucketPassRate(byRouter.both).toFixed(1)}% overall
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto w-full max-w-6xl px-6 pb-20">
        <div className="mb-4 flex items-baseline justify-between">
          <Text variant="heading2" as="h2">
            Test files and trend
          </Text>
          <span className="text-sm text-kumo-subtle">
            {latestFiles.length} files in the latest run · last {trend.length} run
            {trend.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className={CARD}>
          <CompatibilityViews cells={latestFiles} trends={trends} nextRef={nextRef} />
        </div>
      </section>
    </>
  );
}

/**
 * The /compatibility dashboard. `nextRefs` are the Next.js versions the toggle
 * switches between (one version hides the toggle); `selected` is shown first.
 * Every version is loaded and rendered on the server, so the toggle switches
 * instantly, and the trend chart draws the other versions faded.
 */
export async function CompatibilityDashboard({
  nextRefs,
  selected,
}: {
  nextRefs: readonly string[];
  selected: string;
}) {
  const versions = await Promise.all(
    nextRefs.map(async (nextRef) => ({ nextRef, ...(await loadData(KIND, nextRef)) })),
  );
  const trends = versions.map(({ nextRef, trend }) => ({ nextRef, points: trend }));

  return (
    <CompatibilityVersionProvider initial={selected}>
      <section className="mx-auto w-full max-w-6xl px-6 pt-16 pb-6">
        <h1 className="text-4xl font-semibold tracking-tight text-kumo-default sm:text-5xl">
          Next.js compatibility
        </h1>
        <p className="mt-4 max-w-2xl text-kumo-subtle">
          Results from the Next.js deploy test suite, run against vinext. Each dot below is one test
          file. Hover for details. The line chart tracks supported and overall pass rates across
          runs.
        </p>
        {nextRefs.length > 1 ? (
          <div className="mt-6 flex">
            <CompatibilityVersionTabs nextRefs={nextRefs} />
          </div>
        ) : null}
      </section>

      {versions.map((version) => (
        <CompatibilityVersionPanel key={version.nextRef} nextRef={version.nextRef}>
          <VersionResults {...version} trends={trends} />
        </CompatibilityVersionPanel>
      ))}

      <section className="mx-auto w-full max-w-4xl px-6 pb-24">
        <div className="flex flex-col items-start gap-3 rounded-lg bg-kumo-base p-6 ring ring-kumo-hairline">
          <Text variant="heading3" as="h3">
            How this works
          </Text>
          <p className="text-sm leading-relaxed text-kumo-subtle">
            The Next.js deploy test suite runs nightly against vinext. The GitHub Actions workflow
            aggregates each test file&apos;s pass / fail / skip counts and POSTs the results to this
            app&apos;s ingest endpoint, where they are stored in a D1 database. Each suite is
            classified by which router(s) its fixture exercises (App Router, Pages Router, or both —
            &quot;mixed&quot;). Mixed suites are counted toward both router pass rates, so adding
            the App and Pages numbers exceeds the total. Suites without an on-disk fixture (config /
            build / edge-runtime tests) are bucketed under &quot;Other&quot;. Results are keyed by{" "}
            <code>kind</code> so additional suites (e.g. ecosystem apps, Vitest) can be added later
            without schema changes.
          </p>
          <p className="text-sm leading-relaxed text-kumo-subtle">
            The supported pass rate excludes suites classified as deferred, specific to the Next.js
            compiler, or awaiting equivalent Vite coverage. The overall pass rate retains their raw
            results. Both rates exclude tests skipped by Next.js itself. Support classifications are
            joined when this page is read, so they apply consistently to historical runs without
            rewriting stored results.
          </p>
          <p className="text-sm leading-relaxed text-kumo-subtle">
            Router and support classifications are both applied at read time. Reclassifying a suite
            therefore updates its supported rate, color, and router bucket across every historical
            run while leaving the stored raw results and overall rate unchanged.
          </p>
          <LinkButton
            variant="outline"
            size="sm"
            icon={<ArrowSquareOutIcon />}
            href="https://github.com/cloudflare/vinext/actions/workflows/nextjs-deploy-suite.yml"
            external
          >
            View deploy suite runs
          </LinkButton>
        </div>
      </section>
    </CompatibilityVersionProvider>
  );
}
