const stylesheetUrl = new URL("../styles/global.css", import.meta.url);

export default function Home() {
  return <a href={stylesheetUrl.href}>Stylesheet</a>;
}
