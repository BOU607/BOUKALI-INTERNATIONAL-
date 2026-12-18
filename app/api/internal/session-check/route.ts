import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { authorizeToken } from "@/lib/session-access";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";
import { assessSession, nowSeconds, sessionEnforced } from "@/lib/session-policy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function sessionCheckResponse(ok: boolean): NextResponse {
  const response = NextResponse.json({ ok });
  // Next adds RSC, Next-Router-State-Tree, and Next-Router-Prefetch, then appends this value.
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

/**
 * Node-side registry check used by edge middleware. Returns only ok or not ok.
 * Dashboard watches pass ?watch=1. That check still does not refresh lastActive.
 * When enforcement is off, the watch follows the legacy cookie role so production
 * dashboards keep working. Middleware calls this route without the query.
 */
export async function GET(req: NextRequest) {
  const watch = req.nextUrl.searchParams.get("watch") === "1";
  if (!sessionEnforced(process.env)) {
    if (!watch) return sessionCheckResponse(false);
    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) return sessionCheckResponse(false);
    try {
      const token = await getToken({ req, secret });
      if (token?.role === "seller") return sessionCheckResponse(true);
      if (token?.role === "admin") return sessionCheckResponse(await isCurrentAdministrator(token));
      return sessionCheckResponse(false);
    } catch {
      return sessionCheckResponse(false);
    }
  }
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return sessionCheckResponse(false);
  try {
    const token = await getToken({ req, secret });
    if (!token) return sessionCheckResponse(false);
    const verdict = assessSession(token, nowSeconds(), process.env);
    if (!verdict.ok) return sessionCheckResponse(false);
    const access = await authorizeToken(token);
    if (!access.ok) return sessionCheckResponse(false);
    if (token.role === "admin" && !(await isCurrentAdministrator(token))) return sessionCheckResponse(false);
    return sessionCheckResponse(true);
  } catch {
    return sessionCheckResponse(false);
  }
}
