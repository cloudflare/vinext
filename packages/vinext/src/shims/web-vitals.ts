import { useEffect, useRef } from "react";
import { onCLS, onLCP, onINP, onFCP, onTTFB, type MetricType } from "web-vitals";

type WebVitalsMetric = MetricType;
type ReportWebVitalsCallback = (metric: WebVitalsMetric) => void;

export function useReportWebVitals(callback: ReportWebVitalsCallback): void {
  const callbackRef = useRef(callback);

  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  useEffect(() => {
    const reportWebVitals = (metric: WebVitalsMetric) => {
      callbackRef.current(metric);
    };

    // Like Next.js 16.4.6 (client/web-vitals.ts, web-vitals v6,
    // vercel/next.js#97232): no FID, which web-vitals v6 dropped, and CLS,
    // LCP, INP and FCP are also reported per soft navigation, each metric
    // carrying the navigation it belongs to (`navigationId`, `navigationURL`)
    // where the browser exposes soft navigations. TTFB has no soft report.
    onCLS(reportWebVitals, { reportSoftNavs: true });
    onLCP(reportWebVitals, { reportSoftNavs: true });
    onINP(reportWebVitals, { reportSoftNavs: true });
    onFCP(reportWebVitals, { reportSoftNavs: true });
    onTTFB(reportWebVitals);
  }, []);
}

export type { WebVitalsMetric, ReportWebVitalsCallback };

// `next/web-vitals` is CommonJS in Next.js, so a default import receives its
// `module.exports`: the entry's public API (packages/next/src/client/web-vitals.ts).
export default {
  useReportWebVitals,
};
