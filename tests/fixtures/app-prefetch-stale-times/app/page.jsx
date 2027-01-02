import { LinkAccordion } from "./components/link-accordion";

export default function HomePage() {
  return (
    <>
      <p id="home-page">Home Page [prefetch-sentinel]</p>
      <LinkAccordion href="/static-page" id="to-static-page">
        To Static Page
      </LinkAccordion>
      <LinkAccordion href="/static-page-no-prefetch" id="to-static-page-no-prefetch">
        To Static Page No Prefetch
      </LinkAccordion>
    </>
  );
}
