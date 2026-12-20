// Importing CommonJS-only packages from node_modules must work in Pages
// Router SSR, as it does in Next.js (issue #585).
import voidElements, { hr } from "cjs-void-elements";
import { hljs, loadCore } from "cjs-highlight";
import memberExports, {
  member,
  defined,
  hidden,
  __cjs_module_runner_transform as markerName,
} from "cjs-member-exports";
import * as memberNamespace from "cjs-member-exports";
import nestedDefault from "cjs-nested-default";
import esModuleDefault, { named as esModuleNamed } from "cjs-es-module";
import { named as getterNamed, reads as getterDefaultReads } from "cjs-es-module-getter";
import liveDefault, { setDefault } from "cjs-es-module-live";
import { fromB as esmCycleFromB } from "cjs-esm-cycle";
import { directory, suffixedFile } from "cjs-dirname";
import { optional, loadLanguage } from "cjs-lazy-require";
import { condition, file, requireOnly, localCondition, extensionless } from "cjs-require-condition";
import { field, block, instance } from "cjs-class-require";
import thisExports from "cjs-this-exports";
import wrapperScope from "cjs-wrapper-scope";
import { named, kind, facades } from "cjs-require-esm";
import {
  value as guardedValue,
  lazy as guardedLazy,
  code as guardedCode,
  importCode as guardedImportCode,
  aliasCode as guardedAliasCode,
  style as guardedStyle,
} from "cjs-guarded-import-only";
import hashbang from "cjs-hashbang";
import typeofRequire from "cjs-typeof-require";
import escapedIdentifiers from "cjs-escaped-identifiers";
import { forms, dualForms } from "cjs-require-forms";
import { linkedCondition } from "cjs-linked";
import generatedNames from "cjs-generated-names";
import { condition as topLevelReturnCondition } from "cjs-top-level-return";
import { format } from "esm-module-entry";
import { kinds as esmRequireTargetKinds } from "cjs-require-esm-target";
import cycle from "cjs-cycle";
import legacy from "../lib/legacy.vinext-require.js";
import markerComment from "../lib/marker-comment.js";
import { required as moduleExportsKey } from "cjs-module-exports-key";

export default function HomePage() {
  setDefault("updated");
  return (
    <>
      <p id="default-import">br is void: {String(voidElements.br)}</p>
      <p id="named-import">hr is void: {String(hr)}</p>
      <p id="required-files">
        {hljs.highlight("xml", "<a/>")} {String(loadCore() === hljs)}
      </p>
      <p id="member-exports">
        member exports: {member} {defined} {hidden} {String(memberExports.member === member)}
      </p>
      <p id="nested-default">nested default: {JSON.stringify(nestedDefault)}</p>
      <p id="es-module-default">
        es module default: {String(esModuleDefault)} {esModuleNamed}
      </p>
      <p id="es-module-getter">
        es module getter: {getterNamed} {getterDefaultReads()} {liveDefault}
      </p>
      <p id="esm-cycle">esm cycle: {String(esmCycleFromB)}</p>
      <p id="dirname">dirname: {directory}</p>
      <p id="suffixed-file">suffixed file: {suffixedFile}</p>
      <p id="lazy-require">
        optional require: {optional} {typeof loadLanguage}
      </p>
      <p id="require-condition">require condition: {condition}</p>
      <p id="require-condition-file">require condition file: {file}</p>
      <p id="require-only">require only: {requireOnly}</p>
      <p id="extensionless-require-target">
        extensionless require target: {extensionless.file} {extensionless.directory}
      </p>
      <p id="class-require">
        class require: {field} {block} {instance}
      </p>
      <p id="this-exports">
        this exports: {thisExports.answer} {String(thisExports.arrowIsTopLevel)} {thisExports.count}
      </p>
      <p id="wrapper-scope">
        wrapper scope: {wrapperScope.kind} {String(wrapperScope.returned)}
      </p>
      <p id="require-esm">
        require esm: {named} {kind} {facades}
      </p>
      <p id="guarded-import-only">
        guarded import only: {guardedValue} {guardedLazy} {guardedCode} {guardedStyle}{" "}
        {guardedImportCode} {guardedAliasCode}
      </p>
      <p id="hashbang">hashbang: {hashbang.kind}</p>
      <p id="escaped-identifiers">escaped identifiers: {escapedIdentifiers.kind}</p>
      <p id="typeof-require">
        typeof require: {typeofRequire.type} {typeofRequire.condition} {typeofRequire.redeclared}
      </p>
      <p id="require-forms">require forms: {forms}</p>
      <p id="require-forms-dual">dual require forms: {dualForms}</p>
      <p id="local-condition">in-root require condition: {localCondition}</p>
      <p id="linked-condition">linked require condition: {linkedCondition}</p>
      <p id="generated-names">
        generated names: {generatedNames.eager} {generatedNames.lazy} {generatedNames.local}{" "}
        {generatedNames.binding}
      </p>
      <p id="top-level-return">top-level return: {topLevelReturnCondition}</p>
      <p id="esm-entry">module entry: {format}</p>
      <p id="esm-require-target">esm require target: {esmRequireTargetKinds}</p>
      <p id="marker-name">
        marker name: {String(markerName)}{" "}
        {String((memberNamespace as Record<string, unknown>)["vinext:commonjs-module-runner"])}
      </p>
      <p id="suffixed-project-file">suffixed project file: {legacy.kind}</p>
      <p id="marker-comment-project-file">marker comment project file: {markerComment.kind}</p>
      <p id="cjs-cycle">cycle: {JSON.stringify(cycle)}</p>
      <p id="module-exports-key">module.exports key: {moduleExportsKey}</p>
    </>
  );
}

export function getServerSideProps() {
  return { props: {} };
}
