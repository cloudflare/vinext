"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  echo,
  redirectExternal,
  redirectToDest,
  reject,
  revalidate,
  revalidateAndRedirect,
  revalidateAndRedirectExternal,
} from "./actions";

// Rendered in the layout so the statuses survive navigations.
export function Controls() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [a, setA] = useState("idle");
  const [b, setB] = useState("idle");
  const [c, setC] = useState("idle");

  async function dispatchResolve() {
    setA("pending");
    try {
      setA(await echo("a-result"));
    } catch {
      setA("rejected");
    }
  }

  async function dispatchReject() {
    setA("pending");
    try {
      await reject();
      setA("resolved");
    } catch {
      setA("rejected");
    }
  }

  async function dispatchRevalidate() {
    setA("pending");
    try {
      setA(await revalidate());
    } catch {
      setA("rejected");
    }
  }

  async function dispatchRedirecting(action: () => Promise<void>) {
    setA("pending");
    try {
      await action();
      setA("resolved");
    } catch {
      // The redirect rejects the caller while the router follows it.
      setA("redirected");
    }
  }

  async function dispatchB() {
    setB("pending");
    try {
      setB(await echo("b-result"));
    } catch {
      setB("rejected");
    }
  }

  async function dispatchBRevalidate() {
    setB("pending");
    try {
      setB(await revalidate());
    } catch {
      setB("rejected");
    }
  }

  async function dispatchC() {
    setC("pending");
    try {
      setC(await echo("c-result"));
    } catch {
      setC("rejected");
    }
  }

  return (
    <div>
      <button id="dispatch-resolve" onClick={dispatchResolve}>
        dispatch resolving action
      </button>
      <button id="dispatch-reject" onClick={dispatchReject}>
        dispatch rejecting action
      </button>
      <button id="dispatch-revalidate" onClick={dispatchRevalidate}>
        dispatch revalidating action
      </button>
      <button id="dispatch-redirect" onClick={() => dispatchRedirecting(redirectToDest)}>
        dispatch redirecting action
      </button>
      <button id="dispatch-redirect-external" onClick={() => dispatchRedirecting(redirectExternal)}>
        dispatch externally redirecting action
      </button>
      <button
        id="dispatch-revalidate-redirect"
        onClick={() => dispatchRedirecting(revalidateAndRedirect)}
      >
        dispatch revalidating redirecting action
      </button>
      <button
        id="dispatch-revalidate-redirect-external"
        onClick={() => dispatchRedirecting(revalidateAndRedirectExternal)}
      >
        dispatch revalidating externally redirecting action
      </button>
      <button id="dispatch-b" onClick={dispatchB}>
        dispatch queued action
      </button>
      <button id="dispatch-b-revalidate" onClick={dispatchBRevalidate}>
        dispatch revalidating queued action
      </button>
      <button id="go-dest" onClick={() => router.push("/nextjs-compat/action-queue/dest")}>
        go to destination
      </button>
      <button id="go-external" onClick={() => router.push("https://external.invalid/landing")}>
        go to external page
      </button>
      <button id="dispatch-c" onClick={dispatchC}>
        dispatch probe action
      </button>
      <button id="shallow-push" onClick={() => window.history.pushState(null, "", "?shallow=1")}>
        shallow push
      </button>
      <div id="search">{searchParams.toString()}</div>
      <div id="status-a" data-status={a}>
        a:{a}
      </div>
      <div id="status-b" data-status={b}>
        b:{b}
      </div>
      <div id="status-c" data-status={c}>
        c:{c}
      </div>
    </div>
  );
}
