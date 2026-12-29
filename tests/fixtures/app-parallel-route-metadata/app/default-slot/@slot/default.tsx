// The slot has no page at /default-slot, so it renders this default.tsx, whose
// metadata heads the route: `children` defines none of its own.
export const metadata = {
  title: "default slot title",
};

export const viewport = {
  themeColor: "#00ff00",
};

export default function Default() {
  return "default slot default";
}
