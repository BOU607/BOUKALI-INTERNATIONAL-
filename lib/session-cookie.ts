import { decode, encode, type JWT } from "next-auth/jwt";
import { limitsForRole, nowSeconds, remainingAbsoluteSeconds, sessionEnforced, type SessionRole } from "./session-policy";

type Env = Record<string, string | undefined>;

/** Same Secure selection NextAuth uses. HTTP local cookies stay non-Secure. */
export function sessionCookieSecure(env: Env): boolean {
  return env.NEXTAUTH_URL?.startsWith("https://") === true || Boolean(env.VERCEL);
}

export function sessionCookieName(env: Env): string {
  return sessionCookieSecure(env) ? "__Secure-next-auth.session-token" : "next-auth.session-token";
}

export function isSessionCookieName(name: string, env: Env): boolean {
  const base = sessionCookieName(env);
  return name === base || name.startsWith(`${base}.`);
}

/** Drop session cookies from a response that must not refresh or clear the browser session. */
export function stripSessionSetCookies(response: Response, env: Env): Response {
  if (typeof response.headers.getSetCookie !== "function") return response;
  const listed = response.headers.getSetCookie();
  if (!listed.some((cookie) => isSessionCookieName(cookie.split("=", 1)[0]?.trim() ?? "", env))) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  const next = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  for (const cookie of listed) {
    const name = cookie.split("=", 1)[0]?.trim() ?? "";
    if (!isSessionCookieName(name, env)) next.headers.append("set-cookie", cookie);
  }
  return next;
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

/** Same chunk size NextAuth uses so a refresh replaces every piece and drops leftovers. */
export const SESSION_COOKIE_CHUNK = 4096 - 163;

export function sessionCookiePieces(name: string, value: string): { name: string; value: string }[] {
  if (value.length <= SESSION_COOKIE_CHUNK) return [{ name, value }];
  const pieces: { name: string; value: string }[] = [];
  const count = Math.ceil(value.length / SESSION_COOKIE_CHUNK);
  for (let index = 0; index < count; index += 1) {
    pieces.push({
      name: `${name}.${index}`,
      value: value.slice(index * SESSION_COOKIE_CHUNK, (index + 1) * SESSION_COOKIE_CHUNK),
    });
  }
  return pieces;
}

export function staleSessionCookieNames(cookieHeader: string, issuedNames: string[], env: Env): string[] {
  const base = sessionCookieName(env);
  const issued = new Set(issuedNames);
  return cookieHeader
    .split(";")
    .map((part) => part.trim().split("=")[0])
    .filter((name) => (name === base || name.startsWith(`${base}.`)) && !issued.has(name));
}

/** Reissue the session after a real page or API request. Does not move loginAt or the registry expiry. */
export async function issueActivityCookie(
  token: JWT,
  now: number,
  secret: string,
  env: Env,
  registryExpiresAt: number
): Promise<{ name: string; value: string; maxAge: number; pieces: { name: string; value: string }[] } | null> {
  if (token.role !== "admin" && token.role !== "seller") return null;
  if (typeof token.loginAt !== "number") return null;
  const limits = limitsForRole(token.role, env);
  const maxAge = Math.min(
    remainingAbsoluteSeconds(token.loginAt, now, limits),
    Math.max(0, registryExpiresAt - now)
  );
  if (maxAge <= 0) return null;
  const value = await encode({
    token: payloadWithoutRegisteredClaims({ ...token, lastActive: now, loginAt: token.loginAt }),
    secret,
    maxAge,
  });
  const name = sessionCookieName(env);
  return { name, value, maxAge, pieces: sessionCookiePieces(name, value) };
}

export function logoutFailureResponse(): { status: 503; body: { error: string; recovery: string } } {
  return {
    status: 503,
    body: {
      error: "Session revocation failed",
      recovery: "Retry logout after the session registry recovers. The cookie stays in place so the retry can name the session. Protected pages stay blocked while the registry is unavailable, and the session remains valid after recovery until logout succeeds or the absolute lifetime ends.",
    },
  };
}

/** Rewrite every session Set-Cookie, including chunks, to the role's remaining absolute lifetime. */
export async function capSessionCookieHeaders(response: Response, env: Env): Promise<Response> {
  if (!sessionEnforced(env)) return response;
  const secret = env.NEXTAUTH_SECRET;
  if (!secret || typeof response.headers.getSetCookie !== "function") return response;
  const listed = response.headers.getSetCookie();
  if (listed.length === 0) return response;
  const base = sessionCookieName(env);
  const parsed = listed.map(parseSetCookie);
  const sessionParts = parsed.filter((part) => part.name === base || part.name.startsWith(`${base}.`));
  if (sessionParts.length === 0) return response;
  const token = joinSessionCookie(base, sessionParts);
  const decoded = token ? await decode({ token, secret }).catch(() => null) : null;
  const loginAt = typeof decoded?.loginAt === "number" ? decoded.loginAt : null;
  const role = decoded?.role === "admin" || decoded?.role === "seller" ? decoded.role : null;
  const maxAge = loginAt !== null && role
    ? remainingAbsoluteSeconds(loginAt, nowSeconds(), limitsForRole(role, env))
    : 0;
  const issued = new Set(sessionParts.map((part) => part.name));
  const rewritten = parsed.map((part) => (
    issued.has(part.name) ? withMaxAge(part.header, maxAge > 0 ? maxAge : 0) : part.header
  ));
  if (!issued.has(base)) rewritten.push(clearedCookie(base));
  for (let index = 0; index < 6; index += 1) {
    const name = `${base}.${index}`;
    if (!issued.has(name)) rewritten.push(clearedCookie(name));
  }
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  const body = await response.arrayBuffer();
  const next = new Response(body, { status: response.status, statusText: response.statusText, headers });
  for (const cookie of rewritten) next.headers.append("set-cookie", cookie);
  return next;
}

function parseSetCookie(header: string): { name: string; header: string } {
  const name = header.split("=", 1)[0]?.trim() ?? "";
  return { name, header };
}

function joinSessionCookie(base: string, parts: { name: string; header: string }[]): string {
  const ordered = [...parts].sort((left, right) => chunkIndex(base, left.name) - chunkIndex(base, right.name));
  return ordered.map((part) => part.header.split(";", 1)[0]?.split("=").slice(1).join("=") ?? "").join("");
}

function chunkIndex(base: string, name: string): number {
  if (name === base) return -1;
  const suffix = Number(name.slice(base.length + 1));
  return Number.isInteger(suffix) ? suffix : 99;
}

function withMaxAge(header: string, maxAge: number): string {
  const parts = header.split(";").map((part) => part.trim()).filter((part) => !/^max-age=/i.test(part) && !/^expires=/i.test(part));
  parts.push(`Max-Age=${maxAge}`);
  if (maxAge > 0) parts.push(`Expires=${new Date(Date.now() + maxAge * 1000).toUTCString()}`);
  return parts.join("; ");
}

function clearedCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
