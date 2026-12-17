import { getToken, type JWT } from "next-auth/jwt";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { contentSecurityPolicy, createNonce, developmentContentSecurityPolicy } from "@/lib/csp";
import { applyConfidentialCacheHeaders, isConfidentialRequest } from "@/lib/confidential-cache";
import { assessSession, nowSeconds, protectedApiAccess, sessionEnforced } from "@/lib/session-policy";
import { issueActivityCookie, sessionCookieOptions } from "@/lib/session-cookie";

/** One enforced policy. next.config.js no longer sends a second Content-Security-Policy. */
function documentPolicy(): { nonce: string; policy: string } {
  const nonce = createNonce();
  const production = process.env.NODE_ENV === "production";
  return {
    nonce,
    policy: production ? contentSecurityPolicy(nonce) : developmentContentSecurityPolicy(),
  };
}

function addSecurityHeaders(res: NextResponse, policy: string): NextResponse {
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("X-XSS-Protection", "1; mode=block");
  res.headers.set("Content-Security-Policy", policy);
  res.headers.delete("Content-Security-Policy-Report-Only");
  return res;
}

function nextWithPolicy(req: NextRequest): NextResponse {
  const { nonce, policy } = documentPolicy();
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("Content-Security-Policy", policy);
  requestHeaders.delete("Content-Security-Policy-Report-Only");
  requestHeaders.set("x-nonce", nonce);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  return addSecurityHeaders(res, policy);
}

function redirectWithPolicy(url: URL): NextResponse {
  return sealConfidential(addSecurityHeaders(NextResponse.redirect(url), documentPolicy().policy));
}

function sealConfidential(res: NextResponse): NextResponse {
  applyConfidentialCacheHeaders(res.headers);
  return res;
}

/** Stay on the host the browser used. Next can rewrite 127.0.0.1 to localhost inside req.nextUrl. */
function loginRedirect(req: NextRequest, pathname: string, callbackPath: string): URL {
  const host = req.headers.get("host") || "";
  const safeHost = /^[A-Za-z0-9.-]+(?::\d+)?$/.test(host);
  const origin = safeHost
    ? `${req.headers.get("x-forwarded-proto") === "https" ? "https" : "http"}://${host}`
    : req.nextUrl.origin;
  const loginUrl = new URL(pathname, origin);
  loginUrl.searchParams.set("callbackUrl", callbackPath);
  return loginUrl;
}

function apiDenied(): NextResponse {
  const res = NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return sealConfidential(addSecurityHeaders(res, documentPolicy().policy));
}

function apiForbidden(): NextResponse {
  const res = NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return sealConfidential(addSecurityHeaders(res, documentPolicy().policy));
}

async function registryAllows(req: NextRequest): Promise<boolean> {
  try {
    const url = new URL("/api/internal/session-check", req.url);
    const res = await fetch(url, {
      method: "GET",
      headers: { cookie: req.headers.get("cookie") ?? "" },
      cache: "no-store",
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return body?.ok === true;
  } catch {
    return false;
  }
}

async function touchActivity(res: NextResponse, token: JWT, secret: string): Promise<NextResponse> {
  const issued = await issueActivityCookie(token, nowSeconds(), secret, process.env);
  if (!issued) return res;
  res.cookies.set(issued.name, issued.value, sessionCookieOptions(process.env, issued.maxAge));
  return res;
}

export async function middleware(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const enforced = sessionEnforced(process.env);
  const apiAccess = enforced ? protectedApiAccess(path, req.method) : null;

  const next = () => {
    const res = nextWithPolicy(req);
    if (isConfidentialRequest(path, req.method)) applyConfidentialCacheHeaders(res.headers);
    return res;
  };

  if (apiAccess) {
    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) return apiDenied();
    let token = null;
    try {
      token = await getToken({ req, secret });
    } catch {
      return apiDenied();
    }
    if (!token) return apiDenied();
    if (path === "/api/visits") {
      const visitVerdict = assessSession(token, nowSeconds(), process.env);
      if (!visitVerdict.ok || !(await registryAllows(req))) return apiDenied();
      if (token.role !== "admin") return apiForbidden();
      return touchActivity(next(), token, secret);
    }
    if (apiAccess === "admin" && token.role !== "admin") return apiDenied();
    if (apiAccess === "seller" && token.role !== "seller") return apiDenied();
    if (apiAccess === "either" && token.role !== "admin" && token.role !== "seller") return apiDenied();
    const verdict = assessSession(token, nowSeconds(), process.env);
    if (!verdict.ok) return apiDenied();
    if (!(await registryAllows(req))) return apiDenied();
    return touchActivity(next(), token, secret);
  }

  if (!path.startsWith("/admin") && !path.startsWith("/seller")) {
    return next();
  }

  // Public seller routes
  if (path === "/seller/login" || path === "/seller/register") {
    return next();
  }

  // Public admin route
  if (path === "/admin/login") {
    return next();
  }

  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path));
  }

  let token: JWT | null = null;
  try {
    token = await getToken({ req, secret });
  } catch {
    return redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path));
  }

  if (!token) {
    return redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path));
  }

  if (path.startsWith("/seller") && token.role !== "seller") {
    return redirectWithPolicy(loginRedirect(req, "/seller/login", path));
  }

  if (path.startsWith("/admin") && token.role !== "admin") {
    return redirectWithPolicy(loginRedirect(req, "/admin/login", path));
  }

  if (enforced) {
    const verdict = assessSession(token, nowSeconds(), process.env);
    if (!verdict.ok || !(await registryAllows(req))) {
      return redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path));
    }
    return touchActivity(next(), token, secret);
  }

  return next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/internal/session-check|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
