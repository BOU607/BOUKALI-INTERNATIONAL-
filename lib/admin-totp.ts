/**
 * Server-only administrator authenticator record.
 * The browser bundle must not import this file. It holds encryption and Redis writes.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "crypto";
import { TOTP, Secret } from "otpauth";
import { getAtomicRedis } from "./redis-client";
import { ADMIN_MFA_EPOCH_MIN, adminMfaAllows, type AdminMfaSnapshot } from "./admin-mfa-decision";

export { ADMIN_MFA_EPOCH_MIN };

export const ADMIN_TOTP_KEY_NAME = "miaha:admin-totp:v1";
/** Survives deletion of the authenticator record. Absence after enrollment is not "MFA off". */
export const ADMIN_MFA_POLICY_KEY = "miaha:admin-mfa-policy:v1";
const HKDF_SALT = "miaha-admin-totp";
const AES_INFO = "secret-aes-v1";
const HMAC_INFO = "recovery-hmac-v1";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_COUNT = 8;
const RECOVERY_BYTES = 16;

type Env = Record<string, string | undefined>;

export type TotpRedis = {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
};

type TestRedis = { client: TotpRedis | null; failure: boolean };
let testRedis: TestRedis = { client: null, failure: false };
let dedicatedClient: TotpRedis | null = null;
let dedicatedUrl = "";
let keyNames = { record: ADMIN_TOTP_KEY_NAME, policy: ADMIN_MFA_POLICY_KEY };
let nowOverride: number | null = null;
let epochQueue: number[] | null = null;

export function resetAdminTotpForTests() {
  testRedis = { client: null, failure: false };
  dedicatedClient = null;
  dedicatedUrl = "";
  nowOverride = null;
  epochQueue = null;
  keyNames = { record: ADMIN_TOTP_KEY_NAME, policy: ADMIN_MFA_POLICY_KEY };
}

export function setAdminTotpEpochsForTests(epochs: number[] | null) {
  epochQueue = epochs ? [...epochs] : null;
}

export function newAdminMfaEpoch(avoid?: number): number {
  if (epochQueue) {
    const next = epochQueue.shift();
    if (next === undefined || !Number.isSafeInteger(next) || next < ADMIN_MFA_EPOCH_MIN || next === avoid) return 0;
    return next;
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const bytes = randomBytes(6);
    let offset = 0;
    for (const byte of bytes) offset = offset * 256 + byte;
    const epoch = ADMIN_MFA_EPOCH_MIN + offset;
    if (epoch !== avoid) return epoch;
  }
  return 0;
}

export function setAdminTotpKeysForTests(names: { record: string; policy: string } | null) {
  keyNames = names ?? { record: ADMIN_TOTP_KEY_NAME, policy: ADMIN_MFA_POLICY_KEY };
}

function totpKeys(): [string, string] {
  return [keyNames.record, keyNames.policy];
}

export function setAdminTotpRedisForTests(client: TotpRedis | null, failure = false) {
  testRedis = { client, failure };
}

export const ADMIN_TOTP_READ_SCRIPT = `
local record = redis.call('HGETALL', KEYS[1])
local policy = redis.call('HGETALL', KEYS[2])
return {record, policy}
`;

export const ADMIN_TOTP_ACCEPT_SCRIPT = `
if redis.call('HGET', KEYS[2], 'enforced') ~= '1' then return 0 end
if redis.call('HGET', KEYS[2], 'generation') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'status') ~= 'active' then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[1] then return 0 end
local last = tonumber(redis.call('HGET', KEYS[1], 'last_step') or '-1')
local step = tonumber(ARGV[2])
if not step or step <= last then return 0 end
redis.call('HSET', KEYS[1], 'last_step', ARGV[2])
return 1
`;

export const ADMIN_TOTP_RECOVERY_SCRIPT = `
if redis.call('HGET', KEYS[2], 'enforced') ~= '1' then return 0 end
if redis.call('HGET', KEYS[2], 'generation') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'status') ~= 'active' then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[1] then return 0 end
local field = 'recovery:' .. ARGV[2]
if redis.call('HGET', KEYS[1], field) ~= '1' then return 0 end
redis.call('HDEL', KEYS[1], field)
return 1
`;

export const ADMIN_TOTP_ACTIVATE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local numeric = tonumber(ARGV[6])
if not numeric or numeric < 4503599627370496 or numeric % 1 ~= 0 then return 0 end
local generation = string.format('%.0f', numeric)
if generation ~= ARGV[6] then return 0 end
if redis.call('EXISTS', KEYS[2]) == 1 then
  if redis.call('HGET', KEYS[2], 'enforced') ~= '1' then return 0 end
  local current = redis.call('HGET', KEYS[2], 'generation')
  if current == false or current == generation then return 0 end
end
redis.call('HSET', KEYS[1],
  'status', 'active',
  'generation', generation,
  'secret', ARGV[1],
  'iv', ARGV[2],
  'tag', ARGV[3],
  'key_id', ARGV[4],
  'last_step', ARGV[5])
for i = 7, #ARGV do
  redis.call('HSET', KEYS[1], 'recovery:' .. ARGV[i], '1')
end
redis.call('HSET', KEYS[2], 'enforced', '1', 'generation', generation)
return numeric
`;

export const ADMIN_TOTP_REPLACE_SCRIPT = `
if redis.call('HGET', KEYS[2], 'enforced') ~= '1' then return 0 end
if redis.call('HGET', KEYS[2], 'generation') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'status') ~= 'active' then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[1] then return 0 end
local numeric = tonumber(ARGV[7])
if not numeric or numeric < 4503599627370496 or numeric % 1 ~= 0 then return 0 end
local generation = string.format('%.0f', numeric)
if generation ~= ARGV[7] or generation == ARGV[1] then return 0 end
local names = redis.call('HKEYS', KEYS[1])
for i = 1, #names do
  if string.sub(names[i], 1, 9) == 'recovery:' then
    redis.call('HDEL', KEYS[1], names[i])
  end
end
redis.call('HSET', KEYS[1],
  'status', 'active',
  'generation', generation,
  'secret', ARGV[2],
  'iv', ARGV[3],
  'tag', ARGV[4],
  'key_id', ARGV[5],
  'last_step', ARGV[6])
for i = 8, #ARGV do
  redis.call('HSET', KEYS[1], 'recovery:' .. ARGV[i], '1')
end
redis.call('HSET', KEYS[2], 'enforced', '1', 'generation', generation)
return numeric
`;

export const ADMIN_TOTP_GENERATION_SCRIPT = `
local policy = redis.call('HGET', KEYS[2], 'generation')
local record = redis.call('HGET', KEYS[1], 'generation')
if policy == false or policy ~= record then return false end
return policy
`;

export function setAdminTotpNowForTests(now: number | null) {
  nowOverride = now;
}

function currentNow(): number {
  return nowOverride ?? Date.now();
}

function unavailable(): AdminMfaSnapshot {
  return { required: true, generation: null, unavailable: true };
}

function inactive(): AdminMfaSnapshot {
  return { required: false, generation: null, unavailable: false };
}

export function adminTotpKeyBytes(env: Env): Buffer | null {
  const raw = env.ADMIN_TOTP_KEY?.trim() ?? "";
  if (!raw) return null;
  try {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) return null;
    return key;
  } catch {
    return null;
  }
}

export function adminTotpKeyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function derivedKey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.from(HKDF_SALT), Buffer.from(info), 32));
}

export function separateAdminTotpKeys(master: Buffer): { encryption: Buffer; recovery: Buffer } {
  const encryption = derivedKey(master, AES_INFO);
  const recovery = derivedKey(master, HMAC_INFO);
  return { encryption, recovery };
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
  const tcp = (env.ADMIN_TOTP_REDIS_URL || env.KV_REDIS_URL || env.kv_REDIS_URL || env.REDIS_URL || "").trim();
  return tcp.startsWith("redis://") || tcp.startsWith("rediss://");
}

function unwrap(result: unknown): unknown {
  if (result && typeof result === "object" && "result" in result) {
    return (result as { result: unknown }).result;
  }
  return result;
}

function pairsFrom(result: unknown): Record<string, string> {
  const value = unwrap(result);
  if (Array.isArray(value)) {
    const fields: Record<string, string> = {};
    for (let index = 0; index < value.length; index += 2) {
      fields[String(value[index])] = String(value[index + 1]);
    }
    return fields;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
  }
  return {};
}

function storedState(result: unknown): { record: Record<string, string>; policy: Record<string, string> } {
  const value = unwrap(result);
  if (Array.isArray(value) && value.length >= 2) {
    return { record: pairsFrom(value[0]), policy: pairsFrom(value[1]) };
  }
  return { record: {}, policy: {} };
}

async function openDedicated(url: string): Promise<TotpRedis> {
  if (dedicatedClient && dedicatedUrl === url) return dedicatedClient;
  const { default: IORedis } = await import("ioredis");
  const redis = new IORedis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    retryStrategy(times) {
      return times > 2 ? null : 100;
    },
  });
  redis.on("error", () => undefined);
  dedicatedUrl = url;
  dedicatedClient = {
    eval(script, keys, args) {
      return redis.eval(script, keys.length, ...keys, ...args);
    },
  };
  return dedicatedClient;
}

async function redisFor(env: Env): Promise<TotpRedis | null> {
  if (testRedis.failure) throw new Error("AdministratorMfaUnavailable");
  if (testRedis.client) return testRedis.client;
  const dedicated = env.ADMIN_TOTP_REDIS_URL?.trim() ?? "";
  if (dedicated.startsWith("redis://") || dedicated.startsWith("rediss://")) {
    return openDedicated(dedicated);
  }
  return getAtomicRedis();
}

function mfaFlag(env: Env): boolean {
  return env.ADMIN_MFA_REQUIRED === "1";
}

function parseActive(fields: Record<string, string>, env: Env): AdminMfaSnapshot {
  const generation = Number(fields.generation);
  const lastStep = Number(fields.last_step);
  const hex = /^[0-9a-f]+$/i;
  const shaped = fields.status === "active"
    && Number.isSafeInteger(generation)
    && generation >= ADMIN_MFA_EPOCH_MIN
    && Number.isInteger(lastStep)
    && lastStep >= 0
    && hex.test(fields.secret ?? "")
    && hex.test(fields.iv ?? "")
    && hex.test(fields.tag ?? "")
    && hex.test(fields.key_id ?? "");
  if (!shaped) return unavailable();
  const key = adminTotpKeyBytes(env);
  if (!key || adminTotpKeyId(key) !== fields.key_id) return unavailable();
  return { required: true, generation, unavailable: false };
}

function policyGeneration(policy: Record<string, string>): number | null {
  if (Object.keys(policy).length === 0) return null;
  const generation = Number(policy.generation);
  if (policy.enforced !== "1" || !Number.isSafeInteger(generation) || generation < ADMIN_MFA_EPOCH_MIN) return Number.NaN;
  return generation;
}

function decideSnapshot(record: Record<string, string>, policy: Record<string, string>, env: Env): AdminMfaSnapshot {
  const generation = policyGeneration(policy);
  const recordPresent = Object.keys(record).length > 0;
  if (Number.isNaN(generation)) return unavailable();
  if (generation === null) {
    if (recordPresent || mfaFlag(env) || !adminPasswordOnlyBeforeEnrollment(env)) return unavailable();
    return inactive();
  }
  if (!recordPresent) return unavailable();
  const active = parseActive(record, env);
  if (active.unavailable || active.generation !== generation) return unavailable();
  return active;
}

export async function readAdminMfaSnapshot(env: Env = process.env): Promise<AdminMfaSnapshot> {
  const configured = envHasRedis(env);
  if (!configured && !testRedis.client && !testRedis.failure) {
    if (adminPasswordOnlyBeforeEnrollment(env) && !mfaFlag(env)) return inactive();
    return unavailable();
  }
  try {
    const redis = await redisFor(env);
    if (!redis) return unavailable();
    const stored = storedState(await redis.eval(ADMIN_TOTP_READ_SCRIPT, totpKeys(), []));
    return decideSnapshot(stored.record, stored.policy, env);
  } catch {
    return unavailable();
  }
}

/** Production and Vercel ignore the test flag, the setup header, and every other test variable. */
export function adminTotpSetupPermitted(env: Env): boolean {
  if (env.NODE_ENV === "production" || env.VERCEL === "1") return false;
  return env.MIAHA_TOTP_TEST === "1";
}

/** Password-only sign-in exists only before enrollment on the isolated local test server. */
export function adminPasswordOnlyBeforeEnrollment(env: Env): boolean {
  return adminTotpSetupPermitted(env);
}

export function encodeCrockford(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(value >> bits) & 31];
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

export function canonicalRecoveryCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const mapped = input.trim().toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (mapped.length !== 26 || ![...mapped].every((char) => CROCKFORD.includes(char))) return null;
  return mapped;
}

export function formatRecoveryCode(canonical: string): string {
  return `${canonical.slice(0, 20).replace(/(.{4})/g, "$1-")}${canonical.slice(20)}`;
}

export function createRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_COUNT) codes.add(encodeCrockford(randomBytes(RECOVERY_BYTES)));
  return [...codes];
}

function recoveryMac(code: string, key: Buffer): string {
  return createHmac("sha256", derivedKey(key, HMAC_INFO)).update(code).digest("hex");
}

function encryptSecret(secret: Buffer, key: Buffer): { secret: string; iv: string; tag: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivedKey(key, AES_INFO), iv);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return {
    secret: ciphertext.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
  };
}

function decryptSecret(fields: Record<string, string>, key: Buffer): Buffer | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", derivedKey(key, AES_INFO), Buffer.from(fields.iv, "hex"));
    decipher.setAuthTag(Buffer.from(fields.tag, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(fields.secret, "hex")),
      decipher.final(),
    ]);
  } catch {
    return null;
  }
}

export function authenticatorSecret(): Secret {
  return new Secret({ size: 20 });
}

export function totpFor(secret: Secret, account = "administrator"): TOTP {
  return new TOTP({
    issuer: "Miaha Market",
    label: account,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret,
  });
}

export function acceptedTotpStep(secret: Secret, token: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(token)) return null;
  const delta = totpFor(secret).validate({ token, window: 1, timestamp: now });
  if (delta === null || delta === undefined) return null;
  return Math.floor(now / 30_000) + delta;
}

function recoveryHashes(codes: string[], key: Buffer): string[] | null {
  if (codes.length !== RECOVERY_COUNT) return null;
  const hashes = codes.map((code) => {
    const canonical = canonicalRecoveryCode(code);
    return canonical ? recoveryMac(canonical, key) : "";
  });
  if (hashes.some((hash) => !hash) || new Set(hashes).size !== hashes.length) return null;
  return hashes;
}

export async function activateAdminTotp(input: {
  env?: Env;
  redis?: TotpRedis;
  secret: Secret;
  code: string;
  recoveryCodes: string[];
  now?: number;
}): Promise<{ ok: true; generation: number } | { ok: false }> {
  const env = input.env ?? process.env;
  const key = adminTotpKeyBytes(env);
  if (!key) return { ok: false };
  const step = acceptedTotpStep(input.secret, input.code, input.now ?? currentNow());
  const hashes = recoveryHashes(input.recoveryCodes, key);
  if (step === null || !hashes) return { ok: false };
  const epoch = newAdminMfaEpoch();
  if (!Number.isSafeInteger(epoch) || epoch < ADMIN_MFA_EPOCH_MIN) return { ok: false };
  const encrypted = encryptSecret(Buffer.from(input.secret.bytes), key);
  const redis = input.redis ?? await redisFor(env).catch(() => null);
  if (!redis) return { ok: false };
  const written = Number(unwrap(await redis.eval(ADMIN_TOTP_ACTIVATE_SCRIPT, totpKeys(), [
    encrypted.secret,
    encrypted.iv,
    encrypted.tag,
    adminTotpKeyId(key),
    String(step),
    String(epoch),
    ...hashes,
  ])));
  return written === epoch ? { ok: true, generation: written } : { ok: false };
}

export async function replaceAdminTotp(input: {
  env?: Env;
  redis?: TotpRedis;
  expectedGeneration: number;
  secret: Secret;
  code: string;
  recoveryCodes: string[];
  now?: number;
}): Promise<{ ok: true; generation: number } | { ok: false }> {
  const env = input.env ?? process.env;
  const key = adminTotpKeyBytes(env);
  if (!key || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < ADMIN_MFA_EPOCH_MIN) return { ok: false };
  const step = acceptedTotpStep(input.secret, input.code, input.now ?? currentNow());
  const hashes = recoveryHashes(input.recoveryCodes, key);
  const epoch = newAdminMfaEpoch(input.expectedGeneration);
  if (step === null || !hashes || epoch < ADMIN_MFA_EPOCH_MIN) return { ok: false };
  const encrypted = encryptSecret(Buffer.from(input.secret.bytes), key);
  const redis = input.redis ?? await redisFor(env).catch(() => null);
  if (!redis) return { ok: false };
  const generation = Number(unwrap(await redis.eval(ADMIN_TOTP_REPLACE_SCRIPT, totpKeys(), [
    String(input.expectedGeneration),
    encrypted.secret,
    encrypted.iv,
    encrypted.tag,
    adminTotpKeyId(key),
    String(step),
    String(epoch),
    ...hashes,
  ])));
  return generation === epoch ? { ok: true, generation } : { ok: false };
}

export type AdminSecondFactor =
  | { ok: true; generation: number | null; amr: "pwd" | "pwd+otp" | "pwd+recovery" }
  | { ok: false };

export async function consumeAdminSecondFactor(code: unknown, env: Env = process.env): Promise<AdminSecondFactor> {
  const snapshot = await readAdminMfaSnapshot(env);
  if (snapshot.unavailable || (snapshot.required && snapshot.generation === null)) return { ok: false };
  if (!snapshot.required) return { ok: true, generation: null, amr: "pwd" };
  const key = adminTotpKeyBytes(env);
  if (!key) return { ok: false };
  let redis: TotpRedis | null;
  try {
    redis = await redisFor(env);
  } catch {
    return { ok: false };
  }
  if (!redis) return { ok: false };
  const stored = storedState(await redis.eval(ADMIN_TOTP_READ_SCRIPT, totpKeys(), []).catch(() => null));
  if (policyGeneration(stored.policy) !== snapshot.generation) return { ok: false };
  const fields = stored.record;
  const generation = String(snapshot.generation);
  const totpCode = typeof code === "string" ? code.trim() : "";
  let consumed = 0;
  if (/^\d{6}$/.test(totpCode)) {
    const secretBytes = decryptSecret(fields, key);
    if (!secretBytes) return { ok: false };
    const step = acceptedTotpStep(Secret.fromHex(secretBytes.toString("hex")), totpCode, currentNow());
    if (step === null) return { ok: false };
    consumed = Number(unwrap(await redis.eval(ADMIN_TOTP_ACCEPT_SCRIPT, totpKeys(), [generation, String(step)])));
  } else {
    const canonical = canonicalRecoveryCode(code);
    if (!canonical) return { ok: false };
    consumed = Number(unwrap(await redis.eval(
      ADMIN_TOTP_RECOVERY_SCRIPT,
      totpKeys(),
      [generation, recoveryMac(canonical, key)]
    )));
  }
  if (consumed !== 1) return { ok: false };
  const current = String(unwrap(await redis.eval(ADMIN_TOTP_GENERATION_SCRIPT, totpKeys(), [])) ?? "");
  if (current !== generation) return { ok: false };
  return {
    ok: true,
    generation: snapshot.generation,
    amr: /^\d{6}$/.test(totpCode) ? "pwd+otp" : "pwd+recovery",
  };
}

export async function administratorEpochAllowed(token: { role?: unknown; mfaEpoch?: unknown } | null, env: Env = process.env): Promise<boolean> {
  if (!token) return false;
  return adminMfaAllows(token.role, token.mfaEpoch, await readAdminMfaSnapshot(env));
}

export function setupTokensMatch(presented: string, expected: string): boolean {
  if (expected.length < 16) return false;
  const actual = Buffer.from(presented);
  const required = Buffer.from(expected);
  if (actual.length !== required.length) {
    timingSafeEqual(required, required);
    return false;
  }
  return timingSafeEqual(actual, required);
}
