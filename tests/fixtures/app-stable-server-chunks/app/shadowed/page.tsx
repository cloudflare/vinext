// A module-level name that an internal build-values binding could collide with.
const __vinextBuildValues = { __VINEXT_BUILD_ID: "shadowed" };

export default function Shadowed() {
  return (
    <main>
      {`build:${process.env.__VINEXT_BUILD_ID}:${Object.keys(__vinextBuildValues).length}`}
    </main>
  );
}
