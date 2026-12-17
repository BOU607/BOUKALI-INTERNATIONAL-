import { encode, type JWT } from "next-auth/jwt";
import { limitsForRole, nowSeconds, remainingAbsoluteSeconds, type SessionRole } from "./session-policy";

type Env = Record<string, string | undefined>;

/** Same Secure selection NextAuth uses. HTTP local cookies stay non-Secure. */
export function sessionCookieSecure(env: Env): boolean {
  return env.NEXTAUTH_URL?.startsWith("https://") === true || Boolean(env.VERCEL);
}

export function sessionCookieName(env: Env): string {
  return sessionCookieSecure(env) ? "__Secure-next-auth.session-token" : "next-auth.session-token";
}

export function sessionCookieOptions(env: Env, maxAge: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: sessionCookieSecure(env),
    path: "/",
    maxAge,
  };
}

function payloadWithoutRegisteredClaims(token: JWT): JWT {
  const next: JWT = { ...token };
  delete next.iat;
  delete next.exp;
  delete next.jti;
  delete next.nbf;
  return next;
}

export async function encodeCappedSession(params: { token?: JWT; secret: string | Buffer; maxAge?: number }, env: Env): Promise<string> {
  const token = payloadWithoutRegisteredClaims(params.token ?? {});
  const now = nowSeconds();
  const role: SessionRole = token.role === "admin" ? "admin" : "seller";
  const loginAt = typeof token.loginAt === "number" ? token.loginAt : now;
  const limits = limitsForRole(role, env);
  const remaining = remainingAbsoluteSeconds(loginAt, now, limits);
  const requested = params.maxAge ?? remaining;
  const maxAge = Math.max(1, Math.min(requested, Math.max(remaining, 1)));
  return encode({ token: { ...token, loginAt }, secret: params.secret, maxAge });
}

/** Reissue the session after a real page or API request. Does not move loginAt. */
export async function issueActivityCookie(
  token: JWT,
  now: number,
  secret: string,
  env: Env
): Promise<{ name: string; value: string; maxAge: number } | null> {
  if (token.role !== "admin" && token.role !== "seller") return null;
  if (typeof token.loginAt !== "number") return null;
  const limits = limitsForRole(token.role, env);
  const maxAge = remainingAbsoluteSeconds(token.loginAt, now, limits);
  if (maxAge <= 0) return null;
  const value = await encode({
    token: payloadWithoutRegisteredClaims({ ...token, lastActive: now, loginAt: token.loginAt }),
    secret,
    maxAge,
  });
  return { name: sessionCookieName(env), value, maxAge };
}
