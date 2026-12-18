import type { JWT } from "next-auth/jwt";
import { readAdminCredentialVersion, writeLocalAdminCredentialVersion, credentialVersionFromEnvironment, isCredentialVersion } from "./admin-credential";
import { getSellerById } from "./sellers-persist";
import { accountKey, bumpAccountGeneration, getSessionStore, type SessionRecord, type SessionSnapshot } from "./session-registry";
import { assessSession, nowSeconds, sessionEnforced } from "./session-policy";

type Env = Record<string, string | undefined>;

export type AccessDecision = { ok: true } | { ok: false; reason: "expired" | "missing" | "revoked" | "mismatch" | "suspended" | "credential" | "unavailable" };

type AccessDeps = {
  load: (sid: string) => Promise<SessionSnapshot>;
  retire: (version: string) => Promise<void>;
  bump: (accountId: string) => Promise<string>;
  sellerStatus: (id: string) => Promise<"approved" | "other" | "unavailable">;
  adminVersion: string | null;
};

export async function decideSessionAccess(
  token: { sid?: string; id?: string; role?: string; loginAt?: number; lastActive?: number },
  now: number,
  env: Env,
  deps: AccessDeps
): Promise<AccessDecision> {
  const verdict = assessSession(token, now, env);
  if (!verdict.ok) return { ok: false, reason: "expired" };
  if (!token.sid || !token.id) return { ok: false, reason: "missing" };
  const role = verdict.role;
  let snapshot: SessionSnapshot;
  try {
    snapshot = await deps.load(token.sid);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const record = snapshot.record;
  if (snapshot.generationState === "bad") return { ok: false, reason: "revoked" };
  if (!record || record.revokedAt !== 0 || now >= record.expiresAt) return { ok: false, reason: "revoked" };
  if (record.role !== role || record.accountId !== accountKey(role, token.id) || record.loginAt !== token.loginAt) {
    return { ok: false, reason: "mismatch" };
  }
  if (!record.generation || record.generation !== snapshot.generation) return { ok: false, reason: "revoked" };
  if (role === "seller") {
    const status = await deps.sellerStatus(token.id);
    if (status === "unavailable") return { ok: false, reason: "unavailable" };
    if (status !== "approved") {
      await deps.bump(record.accountId).catch(() => undefined);
      return { ok: false, reason: "suspended" };
    }
  }
  if (role === "admin") {
    const current = deps.adminVersion;
    const issued = record.credentialVersion;
    if (!current || !issued || issued !== current || snapshot.retired) {
      if (issued && issued !== current) await deps.retire(issued).catch(() => undefined);
      return { ok: false, reason: "credential" };
    }
  }
  return { ok: true };
}

/** Invalidate every administrator session after authenticator enrollment or replacement. */
export async function retireAdministratorSessions(env: Env = process.env): Promise<boolean> {
  if (!sessionEnforced(env)) return true;
  try {
    await bumpAccountGeneration(accountKey("admin", "1"));
    return true;
  } catch {
    return false;
  }
}

export async function authorizeToken(token: JWT, env: Env = process.env): Promise<AccessDecision> {
  const store = await getSessionStore().catch(() => null);
  if (!store) return { ok: false, reason: "unavailable" };
  const adminVersion = await readAdminCredentialVersion(env).catch(() => null);
  return decideSessionAccess(token, nowSeconds(), env, {
    load: (sid) => store.load(sid),
    retire: (version) => store.retireAdminVersion(version),
    bump: (accountId) => store.bumpGeneration(accountId),
    adminVersion,
    sellerStatus: async (id) => {
      try {
        const seller = await getSellerById(id);
        if (!seller) return "other";
        return seller.status === "approved" ? "approved" : "other";
      } catch {
        return "unavailable";
      }
    },
  });
}

/**
 * Isolated credential-change procedure.
 * Replaces the version file with a new label, retires the previous label, and advances the
 * administrator account generation. The label must not be derived from the password.
 * Production changes ADMIN_CREDENTIAL_VERSION and restarts every instance instead.
 */
export async function rotateLocalAdminCredentialVersion(next: string, env: Env = process.env): Promise<void> {
  if (credentialVersionFromEnvironment(env)) throw new Error("CredentialVersionEnvironment");
  if (!isCredentialVersion(next)) throw new Error("CredentialVersionInvalid");
  const current = await readAdminCredentialVersion(env);
  if (!current || next === current) throw new Error("CredentialVersionInvalid");
  await bumpAccountGeneration(accountKey("admin", "1"));
  await writeLocalAdminCredentialVersion(next, env);
  await (await getSessionStore()).retireAdminVersion(current);
}

export function sessionStillMatchesGeneration(record: SessionRecord, generation: string | null): boolean {
  return record.revokedAt === 0 && record.generation === generation;
}
