import { useEffect } from "react";
import { onCLS, onLCP, onINP, onFCP, onTTFB, type MetricType } from "web-vitals";

type WebVitalsMetric = MetricType;
type ReportWebVitalsCallback = (metric: WebVitalsMetric) => void;

// Ported from Next.js: packages/next/src/client/web-vitals.ts (web-vitals v6).
// CLS, LCP, INP and FCP report soft navigations too, so metrics carry the
// navigationURL of the route they belong to after a client-side navigation.
export function useReportWebVitals(reportWebVitalsFn: ReportWebVitalsCallback): void {
  useEffect(() => {
    onCLS(reportWebVitalsFn, { reportSoftNavs: true });
    onLCP(reportWebVitalsFn, { reportSoftNavs: true });
    onINP(reportWebVitalsFn, { reportSoftNavs: true });
    onFCP(reportWebVitalsFn, { reportSoftNavs: true });
    onTTFB(reportWebVitalsFn);
  }, [reportWebVitalsFn]);
}

export type { WebVitalsMetric, ReportWebVitalsCallback };

// `next/web-vitals` is CommonJS in Next.js, so a default import receives its
// `module.exports`: the entry's public API (packages/next/src/client/web-vitals.ts).
export default {
  useReportWebVitals,
};
