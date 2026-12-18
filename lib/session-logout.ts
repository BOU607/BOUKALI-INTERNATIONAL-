import { getToken } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { sessionEnforced } from "./session-policy";
import { revokeSession } from "./session-registry";

export type LogoutRevocation = "revoked" | "absent" | "failed";

/**
 * Revoke the presented session before the cookie is cleared.
 * A registry failure stays failed so the caller does not report a successful server-side logout.
 * Recovery is to retry with the same cookie. While the registry is down, protected routes already fail closed.
 * After the registry recovers, the session remains valid until this revocation succeeds or the absolute lifetime ends.
 */
export async function revokePresentedSession(req: NextRequest, env: Record<string, string | undefined> = process.env): Promise<LogoutRevocation> {
  if (!sessionEnforced(env)) return "absent";
  const secret = env.NEXTAUTH_SECRET;
  if (!secret) return "failed";
  const token = await getToken({ req, secret }).catch(() => null);
  const sid = typeof token?.sid === "string" ? token.sid : "";
  if (!sid) return "absent";
  try {
    await revokeSession(sid);
    return "revoked";
  } catch {
    return "failed";
  }
}
