// A custom 500 page that throws too. A failed Pages render renders it, and
// the failed page's prerender-error line is still logged once.
export default function Custom500(): React.ReactNode {
  throw new Error("boom from 500 page");
}
