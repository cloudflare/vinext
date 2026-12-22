export default async function SideDefault() {
  let protocol = "unresolved";
  let text = "";
  try {
    const url = new URL("../../../src/text-file.txt", import.meta.url);
    protocol = url.protocol;
    if (protocol === "blob:") text = await (await fetch(url)).text();
  } catch {}
  return (
    <p id="side-default-asset" data-protocol={protocol}>
      {text}
    </p>
  );
}
