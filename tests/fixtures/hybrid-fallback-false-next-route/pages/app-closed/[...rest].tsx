// Ranks below `app/app-closed/[slug]`, so it answers only a path that App
// route rejects.
export async function getServerSideProps({ params }: { params: { rest: string[] } }) {
  return { props: { rest: params.rest } };
}

export default function Page({ rest }: { rest: string[] }) {
  return <div id="route">pages app-closed rest: [{rest.join("|")}]</div>;
}
