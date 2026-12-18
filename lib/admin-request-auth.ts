import { cookies, headers } from "next/headers";
import { getToken, type JWT } from "next-auth/jwt";
import { administratorEpochAllowed } from "./admin-totp";

/** A decoded administrator JWT whose MFA generation still matches the authenticator record. */
export async function isCurrentAdministrator(token: { role?: unknown; mfaEpoch?: unknown } | null): Promise<boolean> {
  return administratorEpochAllowed(token);
}

/** Reads the session JWT without running the NextAuth refresh callback. */
export async function jwtFromRequestCookies(): Promise<JWT | null> {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return null;
  try {
    const jar = await cookies();
    const headerList = await headers();
    return await getToken({
      req: {
        headers: Object.fromEntries(headerList.entries()),
        cookies: Object.fromEntries(jar.getAll().map((cookie) => [cookie.name, cookie.value])),
      } as never,
      secret,
    });
  } catch {
    return null;
  }
}
