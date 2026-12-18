import { createHash } from "crypto";
import { compare, hash } from "bcryptjs";
import { getAtomicRedis } from "./redis-client";
import { verifyAdminPassword } from "./admin-password";

/** Failed attempts for one submitted email from one trusted address. */
export const ADMIN_PAIR_LIMIT = 5;
/** Failed attempts from one trusted address, across submitted emails. */
export const ADMIN_IP_LIMIT = 15;
/** Failed attempts for one submitted email, across trusted addresses. */
export const ADMIN_ACCOUNT_LIMIT = 15;
export const ADMIN_WINDOW_MS = 15 * 60 * 1000;

const RESERVE_SCRIPT = `
local windowMs = tonumber(ARGV[1])
local limits = { tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]) }
local counts = {}
for i = 1, #KEYS do
  local count = redis.call('INCR', KEYS[i])
  if redis.call('PTTL', KEYS[i]) < 0 then
    redis.call('PEXPIRE', KEYS[i], windowMs)
  end
  counts[i] = count
end
for i = 1, #KEYS do
  if counts[i] > limits[i] then
    for j = 1, #KEYS do
      local nextCount = redis.call('DECR', KEYS[j])
      if nextCount <= 0 then redis.call('DEL', KEYS[j]) end
    end
    return 0
  end
end
return 1
`;

const RELEASE_SCRIPT = `
for i = 1, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then
    local nextCount = redis.call('DECR', KEYS[i])
    if nextCount <= 0 then redis.call('DEL', KEYS[i]) end
  end
end
return 1
`;

type Env = Record<string, string | undefined>;
type HeaderValue = string | string[] | undefined;
type HeadersLike = Headers | Record<string, HeaderValue>;

type Bucket = { count: number; expiresAt: number };
type Scope = { key: string; limit: number };

const memoryBuckets = new Map<string, Bucket>();
let memoryNow = () => Date.now();
let timingPadOverride: ((password: unknown) => Promise<void>) | null = null;
let reserveOverride: ((scopes: Scope[], windowMs: number) => Promise<boolean> | boolean) | null = null;
let dummyHash: Promise<string> | null = null;

export function resetAdminLoginMemoryForTests(now: () => number = () => Date.now()) {
  memoryBuckets.clear();
  memoryNow = now;
  timingPadOverride = null;
  reserveOverride = null;
}

export function setAdminLoginTimingPadForTests(pad: ((password: unknown) => Promise<void>) | null) {
  timingPadOverride = pad;
}

export function setAdminLoginReserveForTests(hook: ((scopes: Scope[], windowMs: number) => Promise<boolean> | boolean) | null) {
  reserveOverride = hook;
}

export function adminLoginWindowMs(env: Env): number {
  if (env.NODE_ENV === "production" || env.MIAHA_RATE_LIMIT_TEST !== "1") return ADMIN_WINDOW_MS;
  const parsed = Number(env.MIAHA_ADMIN_RATE_WINDOW_MS);
  if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 60_000) return ADMIN_WINDOW_MS;
  return parsed;
}

function usesMemoryStore(env: Env): boolean {
  return env.NODE_ENV !== "production" && env.MIAHA_RATE_LIMIT_TEST === "1" && env.MIAHA_ADMIN_RATE_STORE === "memory";
}

function envHasRedis(env: Env): boolean {
  const httpsUrl = (value: string | undefined) => {
    const trimmed = value?.trim() ?? "";
    return trimmed.startsWith("https://") ? trimmed : "";
  };
  const pairs = [
    [httpsUrl(env.KV_REST_API_URL), env.KV_REST_API_TOKEN],
    [httpsUrl(env.UPSTASH_REDIS_REST_URL), env.UPSTASH_REDIS_REST_TOKEN],
    [httpsUrl(env.kv_REST_API_URL), env.kv_REST_API_TOKEN],
    [httpsUrl(env.REDIS_URL), env.REDIS_TOKEN],
    [httpsUrl(env.kv_REDIS_URL), env.kv_REDIS_TOKEN || env.REDIS_TOKEN],
  ];
  if (pairs.some(([url, token]) => url && token?.trim())) return true;
  const tcp = (env.KV_REDIS_URL || env.kv_REDIS_URL || env.REDIS_URL || "").trim();
  return tcp.startsWith("redis://") || tcp.startsWith("rediss://");
}

function headerValue(headers: HeadersLike | undefined, name: string): string {
  if (!headers) return "";
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? "";
  }
  const record = headers as Record<string, HeaderValue>;
  const raw = record[name] ?? record[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0] ?? "";
  return raw ?? "";
}

function normalizeIp(value: string): string | null {
  const candidate = value.trim().toLowerCase();
  if (!candidate || candidate.length > 64) return null;
  const mapped = candidate.startsWith("::ffff:") ? candidate.slice(7) : candidate;
  const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.exec(mapped);
  if (ipv4) {
    const parts = mapped.split(".").map(Number);
    if (parts.every((part) => part <= 255)) return mapped;
    return null;
  }
  if (/^[0-9a-f:]+$/.test(candidate) && candidate.includes(":")) return candidate;
  return null;
}

/**
 * The socket identity comes from the platform.
 * Forwarding headers supplied by the client are ignored.
 * On Vercel, x-vercel-forwarded-for is set by the platform and is the only accepted header.
 */
export function trustedClientIp(headers: HeadersLike | undefined, env: Env): string {
  if (env.VERCEL === "1") {
    const forwarded = headerValue(headers, "x-vercel-forwarded-for").split(",")[0] ?? "";
    return normalizeIp(forwarded) ?? "unknown";
  }
  return "local";
}

function normalizedEmail(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function adminLoginScopes(submittedEmail: unknown, headers: HeadersLike | undefined, env: Env): Scope[] {
  const email = digest(normalizedEmail(submittedEmail));
  const ip = digest(trustedClientIp(headers, env));
  return [
    { key: `miaha:admin-auth:v1:pair:${email}:${ip}`, limit: ADMIN_PAIR_LIMIT },
    { key: `miaha:admin-auth:v1:ip:${ip}`, limit: ADMIN_IP_LIMIT },
    { key: `miaha:admin-auth:v1:account:${email}`, limit: ADMIN_ACCOUNT_LIMIT },
  ];
}

function activeBucket(key: string, now: number): Bucket | null {
  const bucket = memoryBuckets.get(key);
  if (!bucket || bucket.expiresAt <= now) return null;
  return bucket;
}

function reserveMemory(scopes: Scope[], windowMs: number): boolean {
  const now = memoryNow();
  const snapshot = scopes.map((scope) => [scope.key, activeBucket(scope.key, now)] as const);
  for (const scope of scopes) {
    const current = activeBucket(scope.key, now);
    const next = {
      count: (current?.count ?? 0) + 1,
      expiresAt: current?.expiresAt ?? now + windowMs,
    };
    memoryBuckets.set(scope.key, next);
    if (next.count > scope.limit) {
      for (const [key, previous] of snapshot) {
        if (previous) memoryBuckets.set(key, previous);
        else memoryBuckets.delete(key);
      }
      return false;
    }
  }
  return true;
}

function releaseMemory(scopes: Scope[]) {
  const now = memoryNow();
  for (const scope of scopes) {
    const current = activeBucket(scope.key, now);
    if (!current) continue;
    if (current.count <= 1) memoryBuckets.delete(scope.key);
    else memoryBuckets.set(scope.key, { count: current.count - 1, expiresAt: current.expiresAt });
  }
}

async function reserveRedis(scopes: Scope[], windowMs: number): Promise<boolean> {
  const redis = await getAtomicRedis();
  if (!redis) return false;
  const result = await redis.eval(
    RESERVE_SCRIPT,
    scopes.map((scope) => scope.key),
    [String(windowMs), ...scopes.map((scope) => String(scope.limit))]
  );
  return Number(result) === 1;
}

async function releaseRedis(scopes: Scope[]) {
  const redis = await getAtomicRedis();
  if (!redis) return;
  await redis.eval(RELEASE_SCRIPT, scopes.map((scope) => scope.key), []);
}

async function defaultTimingPad(password: unknown) {
  if (typeof password !== "string" || password.length === 0 || Buffer.byteLength(password, "utf8") > 72) return;
  if (!dummyHash) dummyHash = hash("miaha-admin-login-timing-pad", 12);
  await compare(password, await dummyHash);
}

/**
 * Reserve one administrator attempt, then check the password only if a slot remains.
 * A wrong email, a wrong password, a full window, and an unavailable store all return false.
 */
export async function consumeAdminLoginAttempt(input: {
  submittedEmail: unknown;
  submittedPassword: unknown;
  headers?: HeadersLike;
  env: Env;
  verify?: (password: unknown, env: Env) => Promise<boolean>;
  timingPad?: (password: unknown) => Promise<void>;
}): Promise<boolean> {
  const env = input.env;
  const scopes = adminLoginScopes(input.submittedEmail, input.headers, env);
  const windowMs = adminLoginWindowMs(env);
  const memory = usesMemoryStore(env);
  let allowed = false;
  let reserved = false;
  try {
    if (reserveOverride && env.NODE_ENV !== "production") {
      allowed = await reserveOverride(scopes, windowMs);
      reserved = allowed;
    } else if (memory) {
      allowed = reserveMemory(scopes, windowMs);
      reserved = allowed;
    } else if (!envHasRedis(env)) {
      allowed = env.NODE_ENV !== "production";
    } else {
      allowed = await reserveRedis(scopes, windowMs);
      reserved = allowed;
    }
  } catch {
    console.error("Administrator sign-in limiter is unavailable.");
    return false;
  }
  if (!allowed) return false;

  try {
    const configured = env.ADMIN_EMAIL?.trim().toLowerCase() ?? "";
    const submitted = normalizedEmail(input.submittedEmail);
    if (!configured || submitted !== configured) {
      await (input.timingPad ?? timingPadOverride ?? defaultTimingPad)(input.submittedPassword);
      return false;
    }
    const accepted = await (input.verify ?? verifyAdminPassword)(input.submittedPassword, env);
    if (!accepted) return false;
    if (!reserved) return true;
    try {
      if (memory) releaseMemory(scopes);
      else await releaseRedis(scopes);
    } catch {
      console.error("Administrator sign-in limiter is unavailable.");
    }
    return true;
  } catch {
    return false;
  }
}
