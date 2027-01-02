// /feed only has a children page. Next.js strict route matching fails the
// build for a slot with neither a page nor a default for a URL.
export default function ModalDefault() {
  return null;
}
