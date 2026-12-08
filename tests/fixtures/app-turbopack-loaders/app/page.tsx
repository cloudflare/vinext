// @ts-expect-error -- module made by a loader
import bytes from "./bytes.bin.txt";
import typescript from "./value.test-file";
// @ts-expect-error -- module made by a loader
import { mode, target } from "./server.misc-test";
// @ts-expect-error -- module made by a loader
import ClientTarget from "./client/client.misc-test";
// @ts-expect-error -- module made by a loader
import conditions from "./file.cond.js";
import ClientConditions from "./client/conditions";
// @ts-expect-error -- module made by a loader
import reversed from "./data.words?reverse";
// @ts-expect-error -- module made by a loader
import upper from "./data.words?upper";
// @ts-expect-error -- module made by a loader
import customQuery from "./data.words?t=custom";
// @ts-expect-error -- module made by a loader
import absolute from "./input.resolve-test?absolute=absolute";
// @ts-expect-error -- module made by a loader
import relative from "./input.resolve-test?relative=relative";
// @ts-expect-error -- module made by a loader
import callback from "./input.resolve-test?callback";
// @ts-expect-error -- module made by a loader
import fsRead from "./data.fs-test";
// @ts-expect-error -- module made by a loader
import stub from "./stub.js?test=hi";
import "./styles.tint.css";
// @ts-expect-error -- module made by a loader
import settings, { name as settingsName } from "./settings.kv";
import site, { site as siteName } from "./site.conf";
// @ts-expect-error -- module made by a loader
import rawWords from "./data.words?raw";
// @ts-expect-error -- module made by a loader
import hidden from "./.hidden.brace";
// @ts-expect-error -- module made by a rule type
import svgUrl from "./test.asset.svg";
// @ts-expect-error -- module made by a rule type
import dataBytes from "./test.data";
// @ts-expect-error -- module made by a rule type
import raw from "./alpha.md";
// @ts-expect-error -- module made by a rule type
import text from "./alpha.notes";
// @ts-expect-error -- module made by a loader
import renamed from "./sample.renamed";
import Logo from "./logo.svg";
// @ts-expect-error -- module made by a loader
import note from "./note.mdx";
// @ts-expect-error -- data URL made a module by a contentType rule
import textData from "data:text/plain,Hello World";
// @ts-expect-error -- data URL made a module by a contentType rule
import jsData from 'data:text/javascript,export default "Hello JS"';
// @ts-expect-error -- data URL made a module by a contentType rule
import imageData from "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export default function Page() {
  return (
    <main>
      <p id="bytes">{bytes}</p>
      <p id="typescript">{typescript}</p>
      <p id="server-target">{target}</p>
      <p id="mode">{mode}</p>
      <ClientTarget />
      <p id="server-conditions">{JSON.stringify(conditions)}</p>
      <ClientConditions />
      <p id="reversed">{reversed}</p>
      <p id="custom-query">{customQuery}</p>
      <p id="upper">{upper}</p>
      <p id="absolute">{absolute}</p>
      <p id="relative">{relative}</p>
      <p id="callback">{callback}</p>
      <p id="fs">{fsRead}</p>
      <p id="stub">{stub}</p>
      <p id="svg">
        <Logo />
      </p>
      <p id="mdx">{note}</p>
      <p id="svg-url">{svgUrl}</p>
      <p id="bytes-type">{dataBytes.constructor.name}</p>
      <p id="bytes-text">{new TextDecoder().decode(dataBytes)}</p>
      <p id="raw">{JSON.stringify(raw)}</p>
      <p id="raw-equals-text">{String(raw === text)}</p>
      <p id="renamed-type">{renamed}</p>
      <p id="raw-query">{rawWords}</p>
      <p id="dotfile">{hidden}</p>
      <p id="json">{JSON.stringify(settings)}</p>
      <p id="json-named">{settingsName}</p>
      <p id="json-type">{JSON.stringify(site)}</p>
      <p id="json-type-named">{siteName}</p>
      <p id="data-text">{textData}</p>
      <p id="data-js">{jsData}</p>
      <p id="data-image">{imageData}</p>
      <p className="tinted">tinted</p>
    </main>
  );
}
