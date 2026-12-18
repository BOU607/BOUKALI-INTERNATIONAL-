import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { administratorAccessDecision, type AccessDecision } from "./admin-api-access";
import { isCurrentAdministrator, jwtFromRequestCookies } from "./admin-request-auth";
import { authOptions } from "./auth";
import { applyConfidentialCacheHeaders } from "./confidential-cache";

export function authorizationResponse(decision: Exclude<AccessDecision, "allowed">): NextResponse {
  const status = decision === "unauthenticated" ? 401 : 403;
  const error = decision === "unauthenticated" ? "Unauthorized" : "Forbidden";
  const response = NextResponse.json({ error }, { status });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

export function notFoundResponse(): NextResponse {
  const response = NextResponse.json({ error: "Not found" }, { status: 404 });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

/** A valid administrator session, or a 401/403 response. Invalid and revoked sessions are 401. */
export async function requireAdministrator(): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  let session: { user?: { role?: string } } | null = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }
  const decision = administratorAccessDecision(session?.user?.role, Boolean(session?.user));
  if (decision !== "allowed") return { ok: false, response: authorizationResponse(decision) };
  if (!(await isCurrentAdministrator(await jwtFromRequestCookies()))) {
    return { ok: false, response: authorizationResponse("unauthenticated") };
  }
  return { ok: true };
}
