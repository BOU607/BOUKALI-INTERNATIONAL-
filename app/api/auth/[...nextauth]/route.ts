import { NextRequest, NextResponse } from "next/server";
import NextAuth from "next-auth";
import { authOptions } from "@/lib/auth";
import { capSessionCookieHeaders, logoutFailureResponse, stripSessionSetCookies } from "@/lib/session-cookie";
import { revokePresentedSession } from "@/lib/session-logout";
import { backgroundSessionRequest, sessionEnforced } from "@/lib/session-policy";

const handler = NextAuth(authOptions);

async function handle(req: NextRequest, context: { params: Promise<{ nextauth: string[] }> }) {
  if (req.nextUrl.pathname.endsWith("/signout")) {
    const revocation = await revokePresentedSession(req);
    if (revocation === "failed") {
      const failure = logoutFailureResponse();
      return NextResponse.json(failure.body, { status: failure.status });
    }
  }
  const response = await handler(req, context);
  const capped = await capSessionCookieHeaders(response, process.env);
  if (sessionEnforced(process.env) && backgroundSessionRequest({ url: req.nextUrl.pathname, method: req.method, headers: req.headers })) {
    return stripSessionSetCookies(capped, process.env);
  }
  return capped;
}

export { handle as GET, handle as POST };
