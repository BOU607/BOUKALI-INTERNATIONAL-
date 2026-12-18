import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { adminCredentialVersion, readAdminCredentialVersion } from "../lib/admin-credential.ts";
import { decideSessionAccess, rotateLocalAdminCredentialVersion } from "../lib/session-access.ts";
import { accountKey, createFileSessionStore, createRedisSessionStore, resetSessionStoreForTests, type NewSession, type SessionSnapshot } from "../lib/session-registry.ts";

const env = {
  NODE_ENV: "development",
  MIAHA_SESSION_TEST: "1",
  MIAHA_SESSION_ABSOLUTE_SECONDS: "45",
  MIAHA_SESSION_IDLE_SECONDS: "20",
};

function input(sid: string, overrides: Partial<NewSession> = {}): NewSession {
  return {
    sid,
    accountId: accountKey("seller", "seller-a"),
    role: "seller",
    loginAt: 1_000,
    expiresAt: 1_045,
    revokedAt: 0,
    credentialVersion: null,
    ...overrides,
  };
}

function token(sid: string, overrides: Record<string, unknown> = {}) {
  return { sid, id: "seller-a", role: "seller", loginAt: 1_000, lastActive: 1_000, ...overrides };
}

describe("administrator credential version", () => {
  it("uses the server version and ignores the password", () => {
    const version = adminCredentialVersion({
      ADMIN_EMAIL: "admin@example.test",
      ADMIN_PASSWORD: "first-password",
      ADMIN_CREDENTIAL_VERSION: "generation-a",
    });
    const changedPassword = adminCredentialVersion({
      ADMIN_EMAIL: "admin@example.test",
      ADMIN_PASSWORD: "second-password",
      ADMIN_CREDENTIAL_VERSION: "generation-a",
    });
    assert.equal(version, "generation-a");
    assert.equal(changedPassword, version);
  });
});

describe("session registry generations", () => {
  it("revokes one session without revoking another, and a generation change keeps both old sessions invalid", async () => {
    const store = createFileSessionStore(join(mkdtempSync(join(tmpdir(), "miaha-sessions-")), "sessions.json"), () => 1_000);
    const first = await store.register(input("sid-1"));
    const second = await store.register(input("sid-2"));
    await store.revokeSid("sid-1");
    assert.notEqual((await store.load("sid-1")).record?.revokedAt, 0);
    assert.equal((await store.load("sid-2")).record?.revokedAt, 0);
    assert.equal((await store.load("sid-2")).record?.generation, first.generation);
    assert.equal(second.generation, first.generation);
    await store.bumpGeneration(accountKey("seller", "seller-a"));
    const current = (await store.load("sid-2")).generation;
    assert.notEqual(current, first.generation);
    const third = await store.register(input("sid-3"));
    assert.equal(third.generation, (await store.load("sid-3")).generation);
    assert.notEqual((await store.load("sid-2")).record?.generation, (await store.load("sid-3")).generation);
    await assert.rejects(store.register(input("sid-1")), /SessionExpired/);
  });

  it("refuses a corrupt generation and does not recreate it", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "miaha-sessions-")), "sessions.json");
    const store = createFileSessionStore(file, () => 1_000);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify({
      accounts: { [accountKey("seller", "seller-a")]: "short" },
      retiredAdminVersions: [],
      sessions: [],
    }));
    await assert.rejects(store.register(input("sid-1")), /SessionStoreUnavailable/);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { accounts: Record<string, string> };
    assert.equal(saved.accounts[accountKey("seller", "seller-a")], "short");
  });

  it("does not revive a revoked session when activity confirmation runs again", async () => {
    const store = createFileSessionStore(join(mkdtempSync(join(tmpdir(), "miaha-sessions-")), "sessions.json"), () => 1_010);
    await store.register(input("sid-1"));
    await store.revokeSid("sid-1");
    const before = (await store.load("sid-1")).record?.expiresAt;
    assert.deepEqual(await store.confirmActive("sid-1"), { ok: false });
    assert.equal((await store.load("sid-1")).record?.expiresAt, before);
    assert.notEqual((await store.load("sid-1")).record?.revokedAt, 0);
  });

  it("removes expired records and serializes concurrent revocation", async () => {
    let now = 1_000;
    const store = createFileSessionStore(join(mkdtempSync(join(tmpdir(), "miaha-sessions-")), "sessions.json"), () => now);
    await store.register(input("short", { expiresAt: 1_010 }));
    await store.register(input("long", { expiresAt: 2_000 }));
    now = 1_010;
    assert.equal((await store.load("short")).record, null);
    assert.ok((await store.load("long")).record);
    const before = (await store.load("long")).generation;
    await Promise.all([
      store.bumpGeneration(accountKey("seller", "seller-a")),
      store.bumpGeneration(accountKey("seller", "seller-a")),
      store.revokeSid("long"),
      store.register(input("late", { expiresAt: 2_000 })),
    ]);
    const late = await store.load("late");
    const long = await store.load("long");
    assert.notEqual(late.generation, before);
    assert.notEqual(long.record?.revokedAt, 0);
    assert.equal(late.record?.revokedAt, 0);
  });
});

describe("session access decisions", () => {
  const depsFor = (snapshot: SessionSnapshot, status: "approved" | "other" | "unavailable" = "approved", adminVersion = "generation-a") => {
    const retired: string[] = [];
    const bumped: string[] = [];
    return {
      retired,
      bumped,
      deps: {
        load: async () => snapshot,
        retire: async (version: string) => {
          retired.push(version);
        },
        bump: async (accountId: string) => {
          bumped.push(accountId);
          return "next-generation";
        },
        sellerStatus: async () => status,
        adminVersion,
      },
    };
  };

  it("allows a current seller generation and denies an older one", async () => {
    const current = depsFor({
      record: { ...input("sid-1"), generation: "g1" },
      generation: "g1",
      retired: false,
    });
    assert.equal((await decideSessionAccess(token("sid-1"), 1_010, env, current.deps)).ok, true);
    const older = depsFor({
      record: { ...input("sid-1"), generation: "g1" },
      generation: "g2",
      retired: false,
    });
    const decision = await decideSessionAccess(token("sid-1"), 1_010, env, older.deps);
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.reason, "revoked");
  });

  it("denies a suspended seller and advances that account generation", async () => {
    const access = depsFor({
      record: { ...input("sid-1"), generation: "g1" },
      generation: "g1",
      retired: false,
    }, "other");
    const decision = await decideSessionAccess(token("sid-1"), 1_010, env, access.deps);
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.reason, "suspended");
    assert.deepEqual(access.bumped, [accountKey("seller", "seller-a")]);
  });

  it("retires an old administrator version without reading a password", async () => {
    const access = depsFor({
      record: {
        ...input("admin-sid", { accountId: accountKey("admin", "1"), role: "admin", credentialVersion: "generation-a" }),
        generation: "g1",
      },
      generation: "g1",
      retired: false,
    }, "approved", "generation-b");
    const decision = await decideSessionAccess(token("admin-sid", { id: "1", role: "admin" }), 1_010, env, access.deps);
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.reason, "credential");
    assert.deepEqual(access.retired, ["generation-a"]);
  });

  it("keeps a revoked, expired, or corrupt record invalid after a newer activity time", async () => {
    const revoked = depsFor({
      record: { ...input("sid-1"), generation: "g1", revokedAt: 1_005 },
      generation: "g1",
      retired: false,
      generationState: "ok",
    });
    const decision = await decideSessionAccess(token("sid-1", { lastActive: 1_030 }), 1_031, env, revoked.deps);
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.reason, "revoked");
    assert.deepEqual(revoked.bumped, []);
    const corrupt = depsFor({
      record: { ...input("sid-1"), generation: "g1" },
      generation: null,
      retired: false,
      generationState: "bad",
    });
    const denied = await decideSessionAccess(token("sid-1", { lastActive: 1_030 }), 1_031, env, corrupt.deps);
    assert.equal(denied.ok, false);
    assert.deepEqual(corrupt.bumped, []);
  });
});

describe("atomic redis scripts", () => {
  it("uses one script for registration, with a key expiry, and does not fall open when the script fails", async () => {
    const scripts: string[] = [];
    const redis = {
      async eval(script: string, _keys: string[], args: string[]) {
        scripts.push(script);
        if (script.includes("TTL")) return 1;
        if (script.includes("return ARGV[1]")) return args[0];
        return "generation-1";
      },
      async get() {
        throw new Error("unexpected");
      },
      async set() {
        throw new Error("unexpected");
      },
      async lpush() {
        return 0;
      },
      async ltrim() {
        return 0;
      },
      async lrange() {
        return [];
      },
    };
    const store = createRedisSessionStore(redis, () => 1_000);
    const registered = await store.register(input("sid-1"));
    assert.equal(registered.generation, "generation-1");
    assert.equal(scripts.length, 1);
    assert.match(scripts[0], /EX/);
    await store.revokeSid("sid-1");
    await store.bumpGeneration(accountKey("seller", "seller-a"));
    assert.equal(scripts.length, 3);
    assert.match(scripts[1], /PTTL/);
    assert.match(scripts[1], /PX/);
    assert.equal(scripts[1].includes("redis.call('TTL'"), false);
    assert.equal(scripts[1].includes("'EX'"), false);
    redis.eval = async () => {
      throw new Error("down");
    };
    await assert.rejects(store.load("sid-1"), /SessionStoreUnavailable/);
  });
});

describe("local credential rotation", () => {
  it("changes the version file and retires the previous version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "miaha-version-"));
    const previousData = process.env.MIAHA_DATA_DIR;
    const previousNodeEnv = process.env.NODE_ENV;
    const previousPassword = process.env.ADMIN_PASSWORD;
    const previousSessionTest = process.env.MIAHA_SESSION_TEST;
    const previousLimits = process.env.MIAHA_SESSION_LIMITS;
    const previousVercel = process.env.VERCEL;
    process.env.MIAHA_DATA_DIR = dir;
    process.env.NODE_ENV = "development";
    process.env.ADMIN_PASSWORD = "this-password-must-not-become-the-version";
    delete process.env.ADMIN_CREDENTIAL_VERSION;
    delete process.env.MIAHA_SESSION_TEST;
    delete process.env.MIAHA_SESSION_LIMITS;
    delete process.env.VERCEL;
    resetSessionStoreForTests();
    try {
      assert.equal(await readAdminCredentialVersion(), "isolated-v1");
      await rotateLocalAdminCredentialVersion("isolated-v2");
      const version = readFileSync(join(dir, "admin-credential-version"), "utf8").trim();
      const registry = JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8")) as { retiredAdminVersions: string[] };
      assert.equal(version, "isolated-v2");
      assert.equal(version.includes("this-password"), false);
      assert.deepEqual(registry.retiredAdminVersions, ["isolated-v1"]);
    } finally {
      if (previousData === undefined) delete process.env.MIAHA_DATA_DIR;
      else process.env.MIAHA_DATA_DIR = previousData;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousPassword === undefined) delete process.env.ADMIN_PASSWORD;
      else process.env.ADMIN_PASSWORD = previousPassword;
      if (previousSessionTest === undefined) delete process.env.MIAHA_SESSION_TEST;
      else process.env.MIAHA_SESSION_TEST = previousSessionTest;
      if (previousLimits === undefined) delete process.env.MIAHA_SESSION_LIMITS;
      else process.env.MIAHA_SESSION_LIMITS = previousLimits;
      if (previousVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = previousVercel;
      resetSessionStoreForTests();
    }
  });
});
