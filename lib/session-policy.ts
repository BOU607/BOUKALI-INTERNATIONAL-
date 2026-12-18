/**
 * Session lifetime policy.
 *
 * Production and Vercel always enforce the role limits below. Removing a session
 * environment variable cannot turn that enforcement off. The safe rollback build
 * is one that still contains this production branch.
 * Test durations are ignored in production, even if the test variables are set.
 * Development uses the legacy 24-hour lifetime unless an explicit mode is set:
 * - MIAHA_SESSION_LIMITS=normal selects the production role limits.
 * - MIAHA_SESSION_TEST=1 selects the short isolated-test window.
 */

export const LEGACY_ABSOLUTE_SECONDS = 24 * 60 * 60;

export const NORMAL_LIMITS = {
  admin: { absoluteSeconds: 8 * 60 * 60, idleSeconds: 15 * 60 },
  seller: { absoluteSeconds: 24 * 60 * 60, idleSeconds: 30 * 60 },
} as const;

export type SessionRole = "admin" | "seller";

export type SessionLimits = {
  absoluteSeconds: number;
  idleSeconds: number;
  source: "production" | "legacy" | "normal" | "test";
};

export type SessionClaims = {
  role?: string;
  loginAt?: number;
  lastActive?: number;
};

export type SessionVerdict =
  | { ok: true; role: SessionRole; limits: SessionLimits }
  | { ok: false; reason: "role" | "missing" | "absolute" | "idle" };

type Env = Record<string, string | undefined>;

export function nowSeconds(date = Date.now()): number {
  return Math.floor(date / 1000);
}

export function policySource(env: Env): SessionLimits["source"] {
  if (env.NODE_ENV === "production" || env.VERCEL === "1") return "production";
  if (env.MIAHA_SESSION_TEST === "1" && testLimits(env, "admin") && testLimits(env, "seller")) return "test";
  if (env.MIAHA_SESSION_LIMITS === "normal") return "normal";
  return "legacy";
}

/** Production enforcement has no off switch. Development stays legacy until a mode is selected. */
export function sessionEnforced(env: Env): boolean {
  const source = policySource(env);
  return source === "production" || source === "normal" || source === "test";
}

export function limitsForRole(role: SessionRole, env: Env): SessionLimits {
  const source = policySource(env);
  if (source === "production" || source === "normal") return { ...NORMAL_LIMITS[role], source };
  if (source === "test") {
    const test = testLimits(env, role)!;
    return { ...test, source };
  }
  return { absoluteSeconds: LEGACY_ABSOLUTE_SECONDS, idleSeconds: LEGACY_ABSOLUTE_SECONDS, source };
}

/** A background prefetch must not move lastActive or rewrite the session cookie. */
export function requestExtendsActivity(headers: { get(name: string): string | null }): boolean {
  if (headers.get("next-router-prefetch") === "1") return false;
  if ((headers.get("purpose") || "").toLowerCase() === "prefetch") return false;
  if ((headers.get("sec-purpose") || "").toLowerCase().includes("prefetch")) return false;
  return true;
}

/**
 * Requests that must not issue or replace a session cookie.
 * Next removes Next-Router-Prefetch before edge middleware runs, so the Node response
 * guard has to see that header on the original request as well.
 */
export function backgroundSessionRequest(input: {
  url?: string;
  method?: string;
  headers: { get(name: string): string | null };
}): boolean {
  if (!requestExtendsActivity(input.headers)) return true;
  const method = (input.method ?? "GET").toUpperCase();
  const path = (input.url ?? "").split("?")[0];
  return method === "GET" && (path === "/api/auth/session" || path.endsWith("/api/auth/session"));
}

/** Short window used only by the isolated development server. Idle must be observable before absolute expiry. */
function testLimits(env: Env, role: SessionRole): { absoluteSeconds: number; idleSeconds: number } | null {
  const specificIdle = Number(env[`MIAHA_SESSION_${role.toUpperCase()}_IDLE_SECONDS`]);
  const specificAbsolute = Number(env[`MIAHA_SESSION_${role.toUpperCase()}_ABSOLUTE_SECONDS`]);
  if (Number.isInteger(specificIdle) && Number.isInteger(specificAbsolute)) {
    return acceptedWindow(specificIdle, specificAbsolute);
  }
  return acceptedWindow(Number(env.MIAHA_SESSION_IDLE_SECONDS), Number(env.MIAHA_SESSION_ABSOLUTE_SECONDS));
}

function acceptedWindow(idle: number, absolute: number): { absoluteSeconds: number; idleSeconds: number } | null {
  if (!Number.isInteger(absolute) || !Number.isInteger(idle)) return null;
  if (idle < 16 || idle > 300) return null;
  if (absolute < idle + 15 || absolute > 3600) return null;
  return { absoluteSeconds: absolute, idleSeconds: idle };
}

export function assessSession(claims: SessionClaims, now: number, env: Env): SessionVerdict {
  if (claims.role !== "admin" && claims.role !== "seller") return { ok: false, reason: "role" };
  const loginAt = finite(claims.loginAt);
  const lastActive = finite(claims.lastActive);
  if (loginAt === null || lastActive === null) return { ok: false, reason: "missing" };
  const limits = limitsForRole(claims.role, env);
  if (now - loginAt >= limits.absoluteSeconds) return { ok: false, reason: "absolute" };
  if (now - lastActive >= limits.idleSeconds) return { ok: false, reason: "idle" };
  return { ok: true, role: claims.role, limits };
}

/** Genuine activity moves lastActive and leaves the original login time unchanged. */
export function claimsAfterActivity(claims: SessionClaims, now: number, env: Env): { loginAt: number; lastActive: number } | null {
  const verdict = assessSession(claims, now, env);
  if (!verdict.ok) return null;
  return { loginAt: claims.loginAt as number, lastActive: now };
}

export function remainingAbsoluteSeconds(loginAt: number, now: number, limits: SessionLimits): number {
  return Math.max(0, loginAt + limits.absoluteSeconds - now);
}

export function protectedApiAccess(path: string, method: string): "admin" | "seller" | "either" | null {
  const verb = method.toUpperCase();
  if (path.startsWith("/api/auth/")) return null;
  if (path.startsWith("/api/seller/")) return "seller";
  if (path.startsWith("/api/admin/") || path === "/api/visits" || path === "/api/buyers" || path.startsWith("/api/buyers/")) {
    return "admin";
  }
  if (path === "/api/products/create" || path === "/api/jobs/create" || path === "/api/services/create") return "admin";
  if (path === "/api/orders" || path.startsWith("/api/orders/")) {
    // Receipt codes and the cron secret stay on these handlers.
    // Email plus an order id is not an administrator session.
    if (
      path.endsWith("/confirm-received")
      || path.endsWith("/receipt-code")
      || path.endsWith("/access-code")
      || path.endsWith("/release-due")
    ) return null;
    return "admin";
  }
  if (path === "/api/payouts/release-due") return null;
  if ((verb === "PUT" || verb === "PATCH" || verb === "DELETE") && /^\/api\/products\/[^/]+$/.test(path)) {
    return "either";
  }
  return null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
