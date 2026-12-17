import { protectedApiAccess } from "./session-policy";

/** How often an open dashboard rechecks the session without counting as activity. */
export const CONFIDENTIAL_WATCH_INTERVAL_MS = 5_000;

export type SessionWatchDecision = "allow" | "deny";

/** A watch may reveal confidential content only after a successful boolean allow. */
export function sessionWatchDecision(status: number | null, ok: unknown): SessionWatchDecision {
  if (status !== 200) return "deny";
  if (ok !== true) return "deny";
  return "allow";
}

export type ConfidentialApplyState = {
  requestGeneration: number;
  currentGeneration: number;
  terminated: boolean;
  concealed: boolean;
  watchStatus: number | null;
  watchOk: unknown;
};

/**
 * A protected response may update React state only for the same live generation
 * and a fresh allow. Termination, concealment, a generation change, or any watch
 * failure discards the payload.
 */
export function decideConfidentialApply(state: ConfidentialApplyState): "apply" | "discard" {
  if (state.terminated || state.concealed) return "discard";
  if (state.requestGeneration !== state.currentGeneration) return "discard";
  if (sessionWatchDecision(state.watchStatus, state.watchOk) !== "allow") return "discard";
  return "apply";
}

/** Local session state already makes the payload stale, so no watch is required. */
export function confidentialApplyBlocked(state: Omit<ConfidentialApplyState, "watchStatus" | "watchOk">): boolean {
  return state.terminated || state.concealed || state.requestGeneration !== state.currentGeneration;
}

/**
 * Successful protected API responses are reviewed once before display.
 * Session-check, auth, public catalog, and non-200 responses are not reviewed again.
 */
export function isConfidentialDataResponse(url: string | undefined, method: string | undefined, status: number): boolean {
  if (status !== 200) return false;
  const path = pathnameOf(url);
  if (!path || path === "/api/internal/session-check" || path.startsWith("/api/auth/")) return false;
  return protectedApiAccess(path, method || "GET") !== null;
}

export const CONFIDENTIAL_CACHE_CONTROL = "private, no-store";

type HeaderWriter = {
  get(name: string): string | null;
  set(name: string, value: string): void;
};

export function varyWithCookie(current: string | number | string[] | null | undefined): string {
  const source = Array.isArray(current) ? current.flatMap((item) => String(item).split(",")) : String(current ?? "").split(",");
  const parts: string[] = [];
  let cookieSeen = false;
  for (const part of source.map((item) => item.trim()).filter(Boolean)) {
    if (part.toLowerCase() === "cookie") {
      if (cookieSeen) continue;
      cookieSeen = true;
    }
    parts.push(part);
  }
  if (!cookieSeen) parts.push("Cookie");
  return parts.join(", ");
}

export function applyConfidentialCacheHeaders(headers: HeaderWriter): void {
  headers.set("Cache-Control", CONFIDENTIAL_CACHE_CONTROL);
  headers.set("Pragma", "no-cache");
  headers.set("Expires", "0");
  headers.set("Vary", varyWithCookie(headers.get("Vary")));
}

/** Pages and APIs whose responses must not be stored or restored from a shared cache. */
export function isConfidentialRequest(url: string | undefined, method: string | undefined): boolean {
  const path = pathnameOf(url);
  if (!path) return false;
  if (path === "/api/internal/session-check") return true;
  if (protectedApiAccess(path, method || "GET")) return true;
  if (path === "/admin/login" || path === "/seller/login" || path === "/seller/register") return false;
  return path === "/admin" || path.startsWith("/admin/") || path === "/seller" || path.startsWith("/seller/");
}

function pathnameOf(url: string | undefined): string {
  if (!url) return "";
  const withoutQuery = url.split("?")[0]?.split("#")[0] ?? "";
  if (withoutQuery.startsWith("http://") || withoutQuery.startsWith("https://")) {
    try {
      return new URL(withoutQuery).pathname || "";
    } catch {
      return "";
    }
  }
  return withoutQuery || "";
}
