"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { signOut } from "next-auth/react";
import { usePathname } from "next/navigation";
import {
  CONFIDENTIAL_WATCH_INTERVAL_MS,
  confidentialApplyBlocked,
  decideConfidentialApply,
  isConfidentialDataResponse,
  sessionWatchDecision,
} from "@/lib/confidential-cache";

type Role = "admin" | "seller";

type ConfidentialContextValue = {
  accepted: boolean;
  endSession: () => Promise<void>;
};

const ConfidentialContext = createContext<ConfidentialContextValue | null>(null);
const LOCK_ATTRIBUTE = "data-confidential-lock";

function fetchUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method;
  if (typeof Request !== "undefined" && input instanceof Request) return input.method;
  return "GET";
}

function closedConfidentialResponse(): Response {
  return new Response(JSON.stringify({ ok: false }), {
    status: 401,
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  });
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  const pending = signals.filter(Boolean);
  if (pending.length === 0) return new AbortController().signal;
  if (pending.length === 1) return pending[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(pending);
  const controller = new AbortController();
  for (const signal of pending) {
    if (signal.aborted) {
      controller.abort();
      return controller.signal;
    }
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

export function ConfidentialSession({ role, children }: { role: Role; children: React.ReactNode }) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const [accepted, setAccepted] = useState(false);
  const pageAbort = useRef(new AbortController());
  const leaving = useRef(false);
  const watchGeneration = useRef(0);

  const conceal = useCallback(() => {
    watchGeneration.current += 1;
    document.documentElement.setAttribute(LOCK_ATTRIBUTE, "1");
    setAccepted(false);
  }, []);

  const fail = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    conceal();
    pageAbort.current.abort();
    const login = role === "admin" ? "/admin/login" : "/seller/login";
    const callback = pathnameRef.current || (role === "admin" ? "/admin" : "/seller/dashboard");
    window.location.assign(`${login}?callbackUrl=${encodeURIComponent(callback)}`);
  }, [conceal, role]);

  const endSession = useCallback(async () => {
    leaving.current = true;
    conceal();
    pageAbort.current.abort();
    try {
      await signOut({ callbackUrl: "/" });
    } catch {
      window.location.assign("/");
    }
  }, [conceal]);

  useEffect(() => {
    const original = window.fetch.bind(window);
    const controller = pageAbort.current;
    let cancelled = false;

    const probe = async () => {
      try {
        const response = await original("/api/internal/session-check?watch=1", {
          cache: "no-store",
          credentials: "include",
        });
        const body = (await response.json().catch(() => null)) as { ok?: unknown } | null;
        return { status: response.status, ok: body?.ok ?? null };
      } catch {
        return { status: null, ok: null };
      }
    };

    let reviewInFlight: Promise<{ status: number | null; ok: unknown }> | null = null;
    const reviewSession = () => {
      if (!reviewInFlight) {
        const run = probe().finally(() => {
          if (reviewInFlight === run) reviewInFlight = null;
        });
        reviewInFlight = run;
      }
      return reviewInFlight;
    };

    const check = async () => {
      const generation = watchGeneration.current;
      const reviewed = await probe();
      const decision = sessionWatchDecision(reviewed.status, reviewed.ok);
      if (cancelled || leaving.current || generation !== watchGeneration.current) return;
      if (decision === "allow") {
        setAccepted(true);
        document.documentElement.removeAttribute(LOCK_ATTRIBUTE);
        return;
      }
      fail();
    };

    conceal();
    void check();
    const timer = window.setInterval(() => {
      void check();
    }, CONFIDENTIAL_WATCH_INTERVAL_MS);

    const onHide = () => {
      watchGeneration.current += 1;
      document.documentElement.setAttribute(LOCK_ATTRIBUTE, "1");
    };
    const onShow = (event: PageTransitionEvent) => {
      const navigation = performance.getEntriesByType("navigation").at(-1) as PerformanceNavigationTiming | undefined;
      if (!event.persisted && navigation?.type !== "back_forward") return;
      conceal();
      void check();
    };
    const onPop = () => {
      conceal();
      void check();
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    window.addEventListener("popstate", onPop);

    const sessionState = (requestGeneration: number) => ({
      requestGeneration,
      currentGeneration: watchGeneration.current,
      terminated: leaving.current || controller.signal.aborted,
      concealed: document.documentElement.getAttribute(LOCK_ATTRIBUTE) === "1",
    });

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = fetchUrl(input);
      const method = requestMethod(input, init);
      const exempt = url.includes("/api/auth/") || url.includes("/api/internal/session-check");
      const requestGeneration = watchGeneration.current;
      if (!exempt && controller.signal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const signal = exempt
        ? init?.signal
        : init?.signal
          ? combineSignals([controller.signal, init.signal])
          : controller.signal;
      const response = await original(input, { ...init, signal, cache: init?.cache ?? "no-store" });
      if (!isConfidentialDataResponse(url, method, response.status)) return response;
      if (confidentialApplyBlocked(sessionState(requestGeneration))) return closedConfidentialResponse();
      const reviewed = await reviewSession();
      const disposition = decideConfidentialApply({
        ...sessionState(requestGeneration),
        watchStatus: reviewed.status,
        watchOk: reviewed.ok,
      });
      if (disposition === "apply") return response;
      if (sessionWatchDecision(reviewed.status, reviewed.ok) !== "allow" && !leaving.current) fail();
      return closedConfidentialResponse();
    };

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("popstate", onPop);
      window.fetch = original;
    };
  }, [conceal, fail]);

  const value = useMemo(() => ({ accepted, endSession }), [accepted, endSession]);
  return (
    <ConfidentialContext.Provider value={value}>
      <div data-confidential-watch-ms={CONFIDENTIAL_WATCH_INTERVAL_MS}>{children}</div>
    </ConfidentialContext.Provider>
  );
}

export function ConfidentialGate({ children }: { children: React.ReactNode }) {
  const session = useContext(ConfidentialContext);
  if (!session?.accepted) {
    return <p className="text-sm text-ink-500">Checking session…</p>;
  }
  return <div data-confidential>{children}</div>;
}

export function SignOutButton({ className = "btn-ghost text-sm py-2" }: { className?: string }) {
  const session = useContext(ConfidentialContext);
  return (
    <button type="button" className={className} onClick={() => void session?.endSession()}>
      Sign out
    </button>
  );
}
