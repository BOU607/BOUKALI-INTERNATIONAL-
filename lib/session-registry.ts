import { randomUUID } from "crypto";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { getAtomicRedis, hasAnyRedisConfig, type RedisLike } from "./redis-client";
import { nowSeconds, type SessionRole } from "./session-policy";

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
};

export type SessionStore = {
  register(input: NewSession): Promise<SessionRecord>;
  load(sid: string): Promise<SessionSnapshot>;
  revokeSid(sid: string): Promise<void>;
  bumpGeneration(accountId: string): Promise<string>;
  retireAdminVersion(version: string): Promise<void>;
};

const SESSION_PREFIX = "miaha:session:";
const GENERATION_PREFIX = "miaha:account-gen:";
const RETIRED_KEY = "miaha:admin-retired-versions";

const REGISTER_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return redis.error_reply('exists')
end
local gen = redis.call('GET', KEYS[1])
if not gen then
  gen = ARGV[2]
  redis.call('SET', KEYS[1], gen)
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
local ttl = redis.call('TTL', KEYS[1])
if ttl < 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
redis.call('SET', KEYS[1], cjson.encode(obj), 'EX', ttl)
return 1
`;

const BUMP_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1])
return ARGV[1]
`;

const LOAD_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return cjson.encode({ generation = '', retired = 0 })
end
local obj = cjson.decode(raw)
local now = tonumber(ARGV[1])
if now >= tonumber(obj['expiresAt']) then
  redis.call('DEL', KEYS[1])
  return cjson.encode({ generation = '', retired = 0 })
end
local gen = redis.call('GET', ARGV[2] .. obj['accountId'])
local retired = 0
if obj['credentialVersion'] and obj['credentialVersion'] ~= cjson.null and obj['credentialVersion'] ~= '' then
  retired = redis.call('SISMEMBER', KEYS[2], obj['credentialVersion'])
end
return cjson.encode({ record = obj, generation = gen or '', retired = retired })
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
        if (!generation) {
          generation = randomUUID();
          db.accounts[input.accountId] = generation;
        }
        if (db.sessions.some((item) => item.sid === input.sid)) throw new Error("SessionExpired");
        const record: SessionRecord = { ...input, generation };
        db.sessions.push(record);
        return record;
      });
    },
    load(sid) {
      return locked((db) => {
        const record = db.sessions.find((item) => item.sid === sid) ?? null;
        return {
          record,
          generation: record ? db.accounts[record.accountId] ?? null : null,
          retired: Boolean(record?.credentialVersion && db.retiredAdminVersions.includes(record.credentialVersion)),
        };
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
  if (hasAnyRedisConfig()) {
    const redis = await getAtomicRedis();
    if (!redis) throw new Error("SessionStoreUnavailable");
    return createRedisSessionStore(redis);
  }
  if (process.env.NODE_ENV === "production") throw new Error("SessionStoreUnavailable");
  const dir = process.env.MIAHA_DATA_DIR?.trim() || join(process.cwd(), "data");
  return createFileSessionStore(join(dir, "sessions.json"));
}

export async function registerSession(input: NewSession): Promise<SessionRecord> {
  return (await getSessionStore()).register(input);
}

export async function revokeSession(sid: string): Promise<void> {
  await (await getSessionStore()).revokeSid(sid);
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

function parseSnapshot(value: unknown): SessionSnapshot {
  const body = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!body || typeof body !== "object") throw new Error("SessionStoreUnavailable");
  const parsed = body as { record?: unknown; generation?: unknown; retired?: unknown };
  const record = isSessionRecord(parsed.record) ? parsed.record : null;
  const generation = typeof parsed.generation === "string" && parsed.generation ? parsed.generation : null;
  return { record, generation, retired: parsed.retired === 1 || parsed.retired === true };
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
