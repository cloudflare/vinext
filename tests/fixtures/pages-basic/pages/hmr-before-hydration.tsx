import type { GetServerSideProps } from "next";
import json from "../lib/hmr-server-data.json";
import { message } from "../lib/hmr-server-data";

export const getServerSideProps: GetServerSideProps = async ({ req }) => ({
  props: { message, json: json.message, middleware: req.headers["x-hmr-middleware"] ?? null },
});

export default function Page(props: { message: string; json: string; middleware: string | null }) {
  return (
    <>
      <h1>Client version one</h1>
      <p data-testid="server-data">{props.message}</p>
      <p data-testid="json-data">{props.json}</p>
      <p data-testid="middleware">{props.middleware}</p>
    </>
  );
}
