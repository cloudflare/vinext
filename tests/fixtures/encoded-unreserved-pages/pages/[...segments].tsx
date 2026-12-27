import type { GetServerSideProps } from "next";

type Props = { data: string; segments: string[] };

export const getServerSideProps: GetServerSideProps<Props> = async ({ params }) => {
  const segments = (params?.segments as string[] | undefined) ?? [];
  return {
    props: { data: segments.join("/") === "admin" ? "admin-page" : "public", segments },
  };
};

export default function Page({ data, segments }: Props) {
  return (
    <p>
      {data}:{segments.join("/")}
    </p>
  );
}
