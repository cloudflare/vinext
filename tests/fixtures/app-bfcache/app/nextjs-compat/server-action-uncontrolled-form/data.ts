import { io } from "next/cache";

// Ported from Next.js: test/e2e/app-dir/cache-components/app/server-action-uncontrolled-form/data.ts
const post = { title: "Post 1 v1" };

export async function getPost() {
  await io();
  return post;
}

export function updatePost(title: string) {
  post.title = title;
}
