import { compare } from "bcryptjs";

/** bcrypt cost embedded in ADMIN_PASSWORD_HASH. Weaker hashes are rejected. */
export const MIN_ADMIN_BCRYPT_COST = 12;
const MAX_BCRYPT_COST = 31;
const BCRYPT_HASH = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
/** bcrypt uses only the first 72 bytes. Longer passwords must not be silently shortened. */
const MAX_PASSWORD_BYTES = 72;

type Env = Record<string, string | undefined>;

/**
 * Production always verifies ADMIN_PASSWORD_HASH.
 * Setting that variable also makes hash verification mandatory in local development.
 * An unset variable on a non-production server keeps the existing local password check,
 * so the isolated server can keep its current configuration until its hash is installed.
 */
export function adminPasswordHashMode(env: Env): "hash" | "legacy" {
  if (env.NODE_ENV === "production") return "hash";
  if (env.ADMIN_PASSWORD_HASH !== undefined) return "hash";
  return "legacy";
}

export function isAcceptableAdminPasswordHash(hash: string): boolean {
  const match = BCRYPT_HASH.exec(hash);
  if (!match) return false;
  const cost = Number(match[1]);
  return cost >= MIN_ADMIN_BCRYPT_COST && cost <= MAX_BCRYPT_COST;
}

/**
 * Check the submitted administrator password.
 * The submitted value is not trimmed, lowercased, or truncated.
 * Hash mode never compares ADMIN_PASSWORD.
 */
export async function verifyAdminPassword(submitted: unknown, env: Env): Promise<boolean> {
  if (typeof submitted !== "string" || submitted.length === 0) return false;
  if (Buffer.byteLength(submitted, "utf8") > MAX_PASSWORD_BYTES) return false;
  if (adminPasswordHashMode(env) === "hash") {
    const hash = env.ADMIN_PASSWORD_HASH ?? "";
    if (!isAcceptableAdminPasswordHash(hash)) return false;
    try {
      return await compare(submitted, hash);
    } catch {
      return false;
    }
  }
  const configured = env.ADMIN_PASSWORD;
  if (typeof configured !== "string" || configured.length === 0) return false;
  return submitted === configured;
}
