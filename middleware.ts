import { getToken, type JWT } from "next-auth/jwt";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { contentSecurityPolicy, createNonce, developmentContentSecurityPolicy } from "@/lib/csp";
import { applyConfidentialCacheHeaders, isConfidentialRequest } from "@/lib/confidential-cache";
import { assessSession, nowSeconds, protectedApiAccess, requestExtendsActivity, sessionEnforced } from "@/lib/session-policy";
import { issueActivityCookie, sessionCookieOptions, staleSessionCookieNames } from "@/lib/session-cookie";
import { adminMfaAllows, interpretAdminMfaResponse, type AdminMfaSnapshot } from "@/lib/admin-mfa-decision";
import { adminMfaNonce, adminMfaProofMatches } from "@/lib/admin-mfa-proof";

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

function strictMfaEnvironment(): boolean {
  return process.env.NODE_ENV === "production"
    || process.env.MIAHA_TOTP_TEST === "1"
    || process.env.ADMIN_MFA_REQUIRED === "1"
    || Boolean(process.env.ADMIN_TOTP_KEY?.trim());
}

async function adminMfaSnapshot(req: NextRequest): Promise<AdminMfaSnapshot> {
  const strict = strictMfaEnvironment();
  try {
    const nonce = adminMfaNonce();
    const res = await fetch(new URL("/api/internal/admin-mfa", req.url), {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      headers: { "x-miaha-mfa-nonce": nonce },
    });
    const body = await res.json().catch(() => null);
    const proofValid = await adminMfaProofMatches(process.env.NEXTAUTH_SECRET?.trim() ?? "", body, nonce);
    return interpretAdminMfaResponse(res.status, body, proofValid, strict);
  } catch {
    return interpretAdminMfaResponse(0, null, false, strict);
  }
}

async function administratorAccepted(req: NextRequest, token: JWT): Promise<boolean> {
  if (token.role !== "admin") return false;
  return adminMfaAllows(token.role, token.mfaEpoch, await adminMfaSnapshot(req));
}

async function confirmedExpiry(req: NextRequest): Promise<number | null> {
  try {
    const url = new URL("/api/internal/session-check", req.url);
    url.searchParams.set("activity", "1");
    const res = await fetch(url, {
      method: "GET",
      headers: { cookie: req.headers.get("cookie") ?? "" },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { ok?: boolean; expiresAt?: unknown } | null;
    return body?.ok === true && typeof body.expiresAt === "number" ? body.expiresAt : null;
  } catch {
    return null;
  }
}

async function touchActivity(
  req: NextRequest,
  res: NextResponse,
  token: JWT,
  secret: string,
  deny: () => NextResponse
): Promise<NextResponse> {
  if (!requestExtendsActivity(req.headers)) return res;
  const expiresAt = await confirmedExpiry(req);
  if (expiresAt === null) return deny();
  const issued = await issueActivityCookie(token, nowSeconds(), secret, process.env, expiresAt);
  if (!issued) return deny();
  const options = sessionCookieOptions(process.env, issued.maxAge);
  for (const name of staleSessionCookieNames(req.headers.get("cookie") ?? "", issued.pieces.map((piece) => piece.name), process.env)) {
    res.cookies.set(name, "", { ...options, maxAge: 0 });
  }
  for (const piece of issued.pieces) {
    res.cookies.set(piece.name, piece.value, options);
  }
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
      if (!(await administratorAccepted(req, token))) return apiDenied();
      return touchActivity(req, next(), token, secret, apiDenied);
    }
    if (apiAccess === "admin" && token.role !== "admin") return apiDenied();
    if (apiAccess === "seller" && token.role !== "seller") return apiDenied();
    if (apiAccess === "either" && token.role !== "admin" && token.role !== "seller") return apiDenied();
    if (token.role === "admin" && !(await administratorAccepted(req, token))) return apiDenied();
    const verdict = assessSession(token, nowSeconds(), process.env);
    if (!verdict.ok) return apiDenied();
    if (!(await registryAllows(req))) return apiDenied();
    return touchActivity(req, next(), token, secret, apiDenied);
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

  if (path.startsWith("/admin") && !(await administratorAccepted(req, token))) {
    return redirectWithPolicy(loginRedirect(req, "/admin/login", path));
  }

  if (enforced) {
    const verdict = assessSession(token, nowSeconds(), process.env);
    if (!verdict.ok || !(await registryAllows(req))) {
      return redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path));
    }
    return touchActivity(req, next(), token, secret, () => redirectWithPolicy(loginRedirect(req, path.startsWith("/seller") ? "/seller/login" : "/admin/login", path)));
  }

  return next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/internal/session-check|api/internal/admin-mfa|api/internal/admin-totp-setup|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
