import { LinkAccordion } from "../components/link-accordion";

export default async function Page() {
  return (
    <>
      <p id="static-page">Static Page [prefetch-sentinel]</p>
      <p>
        <LinkAccordion href="/" id="to-home">
          To home
        </LinkAccordion>
      </p>
    </>
  );
}
