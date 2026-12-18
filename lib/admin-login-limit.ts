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
local time = redis.call('TIME')
local created = time[1] .. ':' .. time[2]
local counts = {}
local windows = {}
for i = 1, #KEYS do
  local count = redis.call('HINCRBY', KEYS[i], 'count', 1)
  local window = redis.call('HGET', KEYS[i], 'window')
  if not window then
    window = created
    redis.call('HSET', KEYS[i], 'window', window)
    redis.call('PEXPIRE', KEYS[i], windowMs)
  end
  counts[i] = count
  windows[i] = window
end
for i = 1, #KEYS do
  if counts[i] > limits[i] then
    for j = 1, #KEYS do
      local nextCount = redis.call('HINCRBY', KEYS[j], 'count', -1)
      if nextCount <= 0 then redis.call('DEL', KEYS[j]) end
    end
    return {0}
  end
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 1 then ttl = windowMs end
local seq = redis.call('INCR', 'miaha:admin-auth:v1:reservation-seq')
redis.call('PEXPIRE', 'miaha:admin-auth:v1:reservation-seq', ttl)
local token = 'miaha:admin-auth:v1:hold:' .. created .. ':' .. seq
redis.call('SET', token, '1', 'PX', ttl)
return {1, windows[1], windows[2], windows[3], token}
`;

const RELEASE_SCRIPT = `
if redis.call('DEL', ARGV[4]) ~= 1 then
  return 0
end
for i = 1, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then
    local window = redis.call('HGET', KEYS[i], 'window')
    local count = tonumber(redis.call('HGET', KEYS[i], 'count') or '0')
    if window == ARGV[i] and count > 0 then
      local nextCount = redis.call('HINCRBY', KEYS[i], 'count', -1)
      if nextCount <= 0 then redis.call('DEL', KEYS[i]) end
    end
  end
end
return 1
`;

export const adminLoginReserveScript = RESERVE_SCRIPT;
export const adminLoginReleaseScript = RELEASE_SCRIPT;

type Env = Record<string, string | undefined>;
type HeaderValue = string | string[] | undefined;
type HeadersLike = Headers | Record<string, HeaderValue>;

type Bucket = { count: number; expiresAt: number };
type Scope = { key: string; limit: number };

const memoryBuckets = new Map<string, Bucket>();
const openHolds = new Set<string>();
let holdSequence = 0;
let memoryNow = () => Date.now();
let lastReservation: { windows: string[]; token: string } | null = null;
let timingPadOverride: ((password: unknown) => Promise<void>) | null = null;
let reserveOverride: ((scopes: Scope[], windowMs: number) => Promise<boolean> | boolean) | null = null;
let dummyHash: Promise<string> | null = null;

export function resetAdminLoginMemoryForTests(now: () => number = () => Date.now()) {
  memoryBuckets.clear();
  openHolds.clear();
  holdSequence = 0;
  lastReservation = null;
  memoryNow = now;
  timingPadOverride = null;
  reserveOverride = null;
}

export function lastAdminLoginReservationForTests(): { windows: string[]; token: string } | null {
  if (!lastReservation) return null;
  return { token: lastReservation.token, windows: [...lastReservation.windows] };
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

function reserveMemory(scopes: Scope[], windowMs: number): { allowed: boolean; windows: string[]; token: string } {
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
      return { allowed: false, windows: [], token: "" };
    }
  }
  const windows = scopes.map((scope) => String(memoryBuckets.get(scope.key)?.expiresAt ?? ""));
  const token = `${windows[0]}:${++holdSequence}`;
  openHolds.add(token);
  return { allowed: true, windows, token };
}

function releaseMemory(scopes: Scope[], windows: string[], token: string) {
  if (!openHolds.delete(token)) return;
  for (let index = 0; index < scopes.length; index += 1) {
    const current = memoryBuckets.get(scopes[index].key);
    if (!current || String(current.expiresAt) !== windows[index] || current.count <= 0) continue;
    if (current.count <= 1) memoryBuckets.delete(scopes[index].key);
    else memoryBuckets.set(scopes[index].key, { count: current.count - 1, expiresAt: current.expiresAt });
  }
}

export function adminLoginMemoryCountForTests(key: string): number | null {
  const bucket = memoryBuckets.get(key);
  if (!bucket || bucket.expiresAt <= memoryNow()) return null;
  return bucket.count;
}

function reservationFrom(result: unknown): { allowed: boolean; windows: string[]; token: string } | null {
  const value = result && typeof result === "object" && "result" in result
    ? (result as { result: unknown }).result
    : result;
  if (!Array.isArray(value) || value.length < 1) return null;
  if (Number(value[0]) !== 1) return { allowed: false, windows: [], token: "" };
  if (value.length !== 5) return null;
  return {
    allowed: true,
    windows: [String(value[1]), String(value[2]), String(value[3])],
    token: String(value[4]),
  };
}

async function reserveRedis(scopes: Scope[], windowMs: number): Promise<{ allowed: boolean; windows: string[]; token: string }> {
  const redis = await getAtomicRedis();
  if (!redis) return { allowed: false, windows: [], token: "" };
  const parsed = reservationFrom(await redis.eval(
    RESERVE_SCRIPT,
    scopes.map((scope) => scope.key),
    [String(windowMs), ...scopes.map((scope) => String(scope.limit))]
  ));
  if (!parsed) return { allowed: false, windows: [], token: "" };
  return parsed;
}

async function releaseRedis(scopes: Scope[], windows: string[], token: string) {
  const redis = await getAtomicRedis();
  if (!redis) return;
  await redis.eval(RELEASE_SCRIPT, scopes.map((scope) => scope.key), [...windows, token]);
}

export async function releaseAdminLoginReservationForTests(input: {
  submittedEmail: unknown;
  headers?: HeadersLike;
  env: Env;
  windows: string[];
  token: string;
}): Promise<void> {
  const scopes = adminLoginScopes(input.submittedEmail, input.headers, input.env);
  if (usesMemoryStore(input.env)) {
    releaseMemory(scopes, input.windows, input.token);
    return;
  }
  await releaseRedis(scopes, input.windows, input.token);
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
  /** Runs after the password is accepted and before its reservation is released. */
  finish?: () => Promise<boolean>;
}): Promise<boolean> {
  const env = input.env;
  const scopes = adminLoginScopes(input.submittedEmail, input.headers, env);
  const windowMs = adminLoginWindowMs(env);
  const memory = usesMemoryStore(env);
  let allowed = false;
  let reserved = false;
  let windows: string[] = [];
  let token = "";
  try {
    if (reserveOverride && env.NODE_ENV !== "production") {
      allowed = await reserveOverride(scopes, windowMs);
      reserved = allowed;
    } else if (memory) {
      const reservation = reserveMemory(scopes, windowMs);
      allowed = reservation.allowed;
      windows = reservation.windows;
      token = reservation.token;
      reserved = allowed;
    } else if (!envHasRedis(env)) {
      allowed = env.NODE_ENV !== "production";
    } else {
      const reservation = await reserveRedis(scopes, windowMs);
      allowed = reservation.allowed;
      windows = reservation.windows;
      token = reservation.token;
      reserved = allowed;
    }
    if (reserved && token) lastReservation = { windows: [...windows], token };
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
    if (input.finish && !(await input.finish())) return false;
    if (!reserved) return true;
    try {
      if (windows.length !== scopes.length || !token) {
        console.error("Administrator sign-in limiter is unavailable.");
      } else if (memory) releaseMemory(scopes, windows, token);
      else await releaseRedis(scopes, windows, token);
    } catch {
      console.error("Administrator sign-in limiter is unavailable.");
    }
    return true;
  } catch {
    return false;
  }
}
