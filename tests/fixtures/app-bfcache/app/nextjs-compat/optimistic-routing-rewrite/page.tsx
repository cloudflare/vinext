import { LinkAccordion } from "./link-accordion";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression/app/page.tsx
const root = "/nextjs-compat/optimistic-routing-rewrite";

export default function Home() {
  return (
    <main>
      <h1>HOME</h1>
      <ul>
        {/* Each prefetch URL below arrives via a beforeFiles rewrite that
            renders a route the URL would not naturally route to. The router
            must not learn a prediction from any of them. */}
        <li>
          <LinkAccordion href={`${root}/myteam/garbage`}>Tree-shorter</LinkAccordion>
        </li>
        <li>
          <LinkAccordion href={`${root}/featured`}>Static-sibling</LinkAccordion>
        </li>
        <li>
          <LinkAccordion href={`${root}/team-shorter`}>Static-visible-null</LinkAccordion>
        </li>
        {/* Click target: prefetch={false}, so revealing it sends nothing. */}
        <li>
          <LinkAccordion href={`${root}/yourteam`} prefetch={false}>
            Your team
          </LinkAccordion>
        </li>
      </ul>
    </main>
  );
}
