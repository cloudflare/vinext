import addon from "extensionless-exports-wrapper";

export const getServerSideProps = () => {
  return { props: { loadedFromPackage: addon.LOADED_FROM_PACKAGE } };
};

export default function Page(props: { loadedFromPackage: boolean }) {
  return <p id="props">{JSON.stringify(props)}</p>;
}
