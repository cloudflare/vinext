"use client";

// Ported from Next.js: test/e2e/app-dir/app/app/report-web-vitals/reporter.js
import { useReportWebVitals } from "next/web-vitals";

// Sends the whole metric, so fields such as navigationType and navigationURL
// reach the collector.
const report = (metric: object) => {
  const blob = new Blob([new URLSearchParams(metric as Record<string, string>).toString()]);
  const vitalsUrl = "https://example.vercel.sh/vitals";
  fetch(vitalsUrl, {
    body: blob,
    method: "POST",
    credentials: "omit",
    keepalive: true,
  });
};

export default function Reporter() {
  useReportWebVitals(report);
  return null;
}
