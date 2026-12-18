import { randomUUID } from "crypto";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { getKvCreds } from "./kv-creds";
import { nowSeconds, sessionEnforced, type SessionRole } from "./session-policy";

export type SessionRecord = {
  sid: string;
  accountId: string;
  role: SessionRole;
  loginAt: number;
  expiresAt: number;
  /** Zero while the individual session is active. */
  revokedAt: number;
  /** Account generation captured when this session was created. */
  generation: string;
  /** Administrator credential generation captured at sign-in. Null for sellers. */
  credentialVersion: string | null;
};

export type NewSession = Omit<SessionRecord, "generation">;

export type SessionSnapshot = {
  record: SessionRecord | null;
  generation: string | null;
  retired: boolean;
  /** Missing or corrupt account generation. Callers must not recreate it from the session record. */
  generationState: "ok" | "bad";
};

export type SessionStore = {
  register(input: NewSession): Promise<SessionRecord>;
  load(sid: string): Promise<SessionSnapshot>;
  /** Read-only proof that the record is still live. Does not change TTL, expiry, or lastActive. */
  confirmActive(sid: string): Promise<{ ok: true; expiresAt: number } | { ok: false }>;
  revokeSid(sid: string): Promise<void>;
  bumpGeneration(accountId: string): Promise<string>;
  retireAdminVersion(version: string): Promise<void>;
};

type RedisLike = {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
};

const SESSION_PREFIX = "miaha:session:";
const GENERATION_PREFIX = "miaha:account-gen:";
const RETIRED_KEY = "miaha:admin-retired-versions";

const REGISTER_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return redis.error_reply('exists')
end
local gen = redis.call('GET', KEYS[1])
if gen == false then
  gen = ARGV[2]
  if type(gen) ~= 'string' or #gen < 16 then
    return redis.error_reply('corrupt')
  end
  redis.call('SET', KEYS[1], gen)
elseif type(gen) ~= 'string' or #gen < 16 then
  return redis.error_reply('corrupt')
end
local obj = cjson.decode(ARGV[1])
obj['generation'] = gen
local ttl = tonumber(ARGV[3])
if ttl < 1 then
  return redis.error_reply('expired')
end
redis.call('SET', KEYS[2], cjson.encode(obj), 'EX', ttl)
return gen
`;

const REVOKE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local obj = cjson.decode(raw)
if tonumber(obj['revokedAt']) ~= 0 then
  return 1
end
obj['revokedAt'] = tonumber(ARGV[1])
-- Redis TTL rounds to the nearest second. Writing that value with EX can move the deadline later.
local remaining = redis.call('PTTL', KEYS[1])
if remaining < 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
redis.call('SET', KEYS[1], cjson.encode(obj), 'PX', remaining)
return 1
`;

const BUMP_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1])
return ARGV[1]
`;

const LOAD_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return cjson.encode({ generation = '', retired = 0, generationState = 'ok' })
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' then
  return cjson.encode({ generation = '', retired = 0, generationState = 'bad' })
end
local now = tonumber(ARGV[1])
if now >= tonumber(obj['expiresAt']) then
  redis.call('DEL', KEYS[1])
  return cjson.encode({ generation = '', retired = 0, generationState = 'ok' })
end
local gen = redis.call('GET', ARGV[2] .. obj['accountId'])
local state = 'ok'
if type(gen) ~= 'string' or #gen < 16 then
  state = 'bad'
  gen = ''
end
local retired = 0
if obj['credentialVersion'] and obj['credentialVersion'] ~= cjson.null and obj['credentialVersion'] ~= '' then
  retired = redis.call('SISMEMBER', KEYS[2], obj['credentialVersion'])
end
return cjson.encode({ record = obj, generation = gen, retired = retired, generationState = state })
`;

const CONFIRM_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' then
  return 0
end
local now = tonumber(ARGV[1])
if tonumber(obj['revokedAt']) ~= 0 or now >= tonumber(obj['expiresAt']) then
  return 0
end
local ttl = redis.call('TTL', KEYS[1])
local gen = redis.call('GET', ARGV[2] .. obj['accountId'])
if type(gen) ~= 'string' or gen ~= obj['generation'] then
  return 0
end
if obj['credentialVersion'] and obj['credentialVersion'] ~= cjson.null and obj['credentialVersion'] ~= '' then
  if redis.call('SISMEMBER', KEYS[2], obj['credentialVersion']) == 1 then
    return 0
  end
end
return cjson.encode({ expiresAt = tonumber(obj['expiresAt']), ttl = ttl })
`;

const RETIRE_SCRIPT = `
redis.call('SADD', KEYS[1], ARGV[1])
return 1
`;

export function accountKey(role: SessionRole, id: string): string {
  return `${role}:${id}`;
}

type FileDatabase = {
  accounts: Record<string, string>;
  retiredAdminVersions: string[];
  sessions: SessionRecord[];
};

export function createFileSessionStore(filePath: string, now: () => number = nowSeconds): SessionStore {
  let chain: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: (db: FileDatabase) => Promise<T> | T): Promise<T> => {
    const run = chain.then(async () => {
      const db = await readDb(filePath);
      const current = now();
      db.sessions = db.sessions.filter((record) => record.expiresAt > current);
      const result = await fn(db);
      await writeDb(filePath, db);
      return result;
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    register(input) {
      return locked((db) => {
        if (input.expiresAt <= now()) throw new Error("SessionExpired");
        let generation = db.accounts[input.accountId];
        if (generation === undefined) {
          generation = randomUUID();
          db.accounts[input.accountId] = generation;
        } else if (!isGeneration(generation)) {
          throw new Error("SessionStoreUnavailable");
        }
        if (db.sessions.some((item) => item.sid === input.sid)) throw new Error("SessionExpired");
        const record: SessionRecord = { ...input, generation };
        db.sessions.push(record);
        return record;
      });
    },
    load(sid) {
      return locked((db) => snapshotFromFile(db, sid));
    },
    confirmActive(sid) {
      return locked((db) => {
        const snapshot = snapshotFromFile(db, sid);
        const record = snapshot.record;
        if (!record || snapshot.generationState === "bad" || snapshot.retired) return { ok: false as const };
        if (record.revokedAt !== 0 || record.expiresAt <= now() || record.generation !== snapshot.generation) {
          return { ok: false as const };
        }
        return { ok: true as const, expiresAt: record.expiresAt };
      });
    },
    revokeSid(sid) {
      return locked((db) => {
        const record = db.sessions.find((item) => item.sid === sid);
        if (record && record.revokedAt === 0) record.revokedAt = now();
      });
    },
    bumpGeneration(accountId) {
      return locked((db) => {
        const generation = randomUUID();
        db.accounts[accountId] = generation;
        return generation;
      });
    },
    retireAdminVersion(version) {
      return locked((db) => {
        if (!db.retiredAdminVersions.includes(version)) db.retiredAdminVersions.push(version);
      });
    },
  };
}

export function createRedisSessionStore(redis: RedisLike, now: () => number = nowSeconds): SessionStore {
  const call = async (script: string, keys: string[], args: string[]) => {
    try {
      return await redis.eval(script, keys, args);
    } catch {
      throw new Error("SessionStoreUnavailable");
    }
  };
  return {
    async register(input) {
      const ttl = input.expiresAt - now();
      if (ttl < 1) throw new Error("SessionExpired");
      const generation = await call(REGISTER_SCRIPT, [GENERATION_PREFIX + input.accountId, SESSION_PREFIX + input.sid], [
        JSON.stringify(input),
        randomUUID(),
        String(ttl),
      ]);
      if (typeof generation !== "string" || !generation) throw new Error("SessionStoreUnavailable");
      return { ...input, generation };
    },
    async load(sid) {
      const raw = await call(LOAD_SCRIPT, [SESSION_PREFIX + sid, RETIRED_KEY], [String(now()), GENERATION_PREFIX]);
      return parseSnapshot(raw);
    },
    async confirmActive(sid) {
      const raw = await call(CONFIRM_SCRIPT, [SESSION_PREFIX + sid, RETIRED_KEY], [String(now()), GENERATION_PREFIX]);
      if (raw === 0 || raw === "0") return { ok: false };
      const body = typeof raw === "string" ? JSON.parse(raw) as { expiresAt?: unknown } : null;
      const expiresAt = typeof body?.expiresAt === "number" ? body.expiresAt : Number(body?.expiresAt);
      if (!Number.isFinite(expiresAt)) return { ok: false };
      return { ok: true, expiresAt };
    },
    async revokeSid(sid) {
      await call(REVOKE_SCRIPT, [SESSION_PREFIX + sid], [String(now())]);
    },
    async bumpGeneration(accountId) {
      const generation = randomUUID();
      const stored = await call(BUMP_SCRIPT, [GENERATION_PREFIX + accountId], [generation]);
      if (stored !== generation) throw new Error("SessionStoreUnavailable");
      return generation;
    },
    async retireAdminVersion(version) {
      await call(RETIRE_SCRIPT, [RETIRED_KEY], [version]);
    },
  };
}

let storePromise: Promise<SessionStore> | null = null;

export function resetSessionStoreForTests(): void {
  storePromise = null;
}

export function getSessionStore(): Promise<SessionStore> {
  if (!storePromise) {
    storePromise = openSessionStore().catch((error) => {
      storePromise = null;
      throw error;
    });
  }
  return storePromise;
}

async function openSessionStore(): Promise<SessionStore> {
  const redis = await openSessionRedis(process.env);
  if (redis) return createRedisSessionStore(redis);
  if (sessionEnforced(process.env) || process.env.NODE_ENV === "production" || process.env.VERCEL === "1") {
    throw new Error("SessionStoreUnavailable");
  }
  const dir = process.env.MIAHA_DATA_DIR?.trim() || join(process.cwd(), "data");
  return createFileSessionStore(join(dir, "sessions.json"));
}

let sessionTcp: import("ioredis").default | null = null;
let sessionTcpUrl = "";

/** Session registry connection. This is not the catalog client, so a registry timeout does not close catalog commands. */
export async function openSessionRedis(env: Record<string, string | undefined>): Promise<RedisLike | null> {
  const dedicated = env.SESSION_REDIS_URL?.trim().replace(/^["']|["']$/g, "") ?? "";
  const shared = (env.KV_REDIS_URL || env.REDIS_URL || env.kv_REDIS_URL || "").trim().replace(/^["']|["']$/g, "");
  const tcp = dedicated || shared;
  if (tcp.startsWith("redis://") || tcp.startsWith("rediss://")) {
    if (!sessionTcp || sessionTcpUrl !== tcp) {
      const { default: IORedis } = await import("ioredis");
      sessionTcpUrl = tcp;
      sessionTcp = new IORedis(tcp, {
        maxRetriesPerRequest: 1,
        connectTimeout: 2_000,
        commandTimeout: 2_000,
        retryStrategy(times) {
          return times > 2 ? null : 100;
        },
      });
      sessionTcp.on("error", () => undefined);
    }
    const client = sessionTcp;
    return {
      eval(script, keys, args) {
        return client.eval(script, keys.length, ...keys, ...args);
      },
    };
  }
  if (dedicated) return null;
  const rest = getKvCreds();
  if (!rest) return null;
  const { createClient } = await import("@vercel/kv");
  const client = createClient({ url: rest.url, token: rest.token, cache: "no-store", enableAutoPipelining: false });
  return {
    eval(script, keys, args) {
      return client.eval(script, keys, args);
    },
  };
}

export function resetSessionRedisForTests(): void {
  sessionTcp = null;
  sessionTcpUrl = "";
}

export async function registerSession(input: NewSession): Promise<SessionRecord> {
  return (await getSessionStore()).register(input);
}

export async function revokeSession(sid: string): Promise<void> {
  await (await getSessionStore()).revokeSid(sid);
}

export async function confirmSessionActivity(sid: string): Promise<{ ok: true; expiresAt: number } | { ok: false }> {
  try {
    return await (await getSessionStore()).confirmActive(sid);
  } catch {
    return { ok: false };
  }
}

export async function bumpAccountGeneration(accountId: string): Promise<string> {
  return (await getSessionStore()).bumpGeneration(accountId);
}

async function readDb(filePath: string): Promise<FileDatabase> {
  try {
    return normalizeDb(JSON.parse(await readFile(filePath, "utf8")) as unknown);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return emptyDb();
    throw new Error("SessionStoreUnavailable");
  }
}

async function writeDb(filePath: string, db: FileDatabase): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(db), "utf8");
  await rename(temporary, filePath);
}

function emptyDb(): FileDatabase {
  return { accounts: {}, retiredAdminVersions: [], sessions: [] };
}

function normalizeDb(value: unknown): FileDatabase {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyDb();
  const body = value as Partial<FileDatabase>;
  const accounts: Record<string, string> = {};
  if (body.accounts && typeof body.accounts === "object" && !Array.isArray(body.accounts)) {
    for (const [key, generation] of Object.entries(body.accounts)) {
      if (typeof generation === "string" && generation) accounts[key] = generation;
    }
  }
  const retired = Array.isArray(body.retiredAdminVersions)
    ? body.retiredAdminVersions.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const sessions = Array.isArray(body.sessions) ? body.sessions.filter(isSessionRecord) : [];
  return { accounts, retiredAdminVersions: retired, sessions };
}

function snapshotFromFile(db: FileDatabase, sid: string): SessionSnapshot {
  const record = db.sessions.find((item) => item.sid === sid) ?? null;
  if (!record) return { record: null, generation: null, retired: false, generationState: "ok" };
  const stored = db.accounts[record.accountId];
  const generation = isGeneration(stored) ? stored : null;
  return {
    record,
    generation,
    retired: Boolean(record.credentialVersion && db.retiredAdminVersions.includes(record.credentialVersion)),
    generationState: generation ? "ok" : "bad",
  };
}

function isGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{16,80}$/.test(value);
}

function parseSnapshot(value: unknown): SessionSnapshot {
  const body = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!body || typeof body !== "object") throw new Error("SessionStoreUnavailable");
  const parsed = body as { record?: unknown; generation?: unknown; retired?: unknown; generationState?: unknown };
  if (parsed.generationState === "bad") {
    return { record: isSessionRecord(parsed.record) ? parsed.record : null, generation: null, retired: false, generationState: "bad" };
  }
  const record = isSessionRecord(parsed.record) ? parsed.record : null;
  const generation = isGeneration(parsed.generation) ? parsed.generation : null;
  return {
    record,
    generation,
    retired: parsed.retired === 1 || parsed.retired === true,
    generationState: record && !generation ? "bad" : "ok",
  };
}

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as SessionRecord;
  return typeof record.sid === "string"
    && typeof record.accountId === "string"
    && (record.role === "admin" || record.role === "seller")
    && typeof record.loginAt === "number"
    && typeof record.expiresAt === "number"
    && typeof record.revokedAt === "number"
    && typeof record.generation === "string"
    && (record.credentialVersion === null || typeof record.credentialVersion === "string");
}
