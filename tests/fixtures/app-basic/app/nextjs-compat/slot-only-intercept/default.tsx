// The canonical photo and signal routes declare `children` here, so Next.js
// 16.4's strict route matching needs it to render at @bar's other URLs too.
// The layout never renders `children`.
export default function Default() {
  return null;
}
