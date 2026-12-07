"use client";

import Link from "next/link";
import { slowAction, slowActionWithRefresh } from "./actions";

export function ActionDiscardingClient() {
  return (
    <main>
      <h1>Action Discarding</h1>
      <button
        id="slow-action"
        onClick={async () => {
          await slowAction();
        }}
      >
        Slow action
      </button>
      <button
        id="slow-action-refresh"
        onClick={async () => {
          await slowActionWithRefresh();
        }}
      >
        Slow action refresh
      </button>
      <Link id="external-link" href="http://external.example/landing">
        External link
      </Link>
    </main>
  );
}
