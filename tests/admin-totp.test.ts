import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, beforeEach } from "node:test";
import { ADMIN_MFA_EPOCH_MIN, adminMfaAllows, interpretAdminMfaResponse } from "../lib/admin-mfa-decision.ts";
import { adminMfaProof, adminMfaProofMatches } from "../lib/admin-mfa-proof.ts";
import {
  ADMIN_MFA_POLICY_KEY,
  ADMIN_TOTP_ACCEPT_SCRIPT,
  ADMIN_TOTP_ACTIVATE_SCRIPT,
  ADMIN_TOTP_GENERATION_SCRIPT,
  ADMIN_TOTP_KEY_NAME,
  ADMIN_TOTP_READ_SCRIPT,
  ADMIN_TOTP_RECOVERY_SCRIPT,
  ADMIN_TOTP_REPLACE_SCRIPT,
  activateAdminTotp,
  adminTotpSetupPermitted,
  authenticatorSecret,
  canonicalRecoveryCode,
  consumeAdminSecondFactor,
  createRecoveryCodes,
  readAdminMfaSnapshot,
  replaceAdminTotp,
  resetAdminTotpForTests,
  setAdminTotpEpochsForTests,
  separateAdminTotpKeys,
  setAdminTotpNowForTests,
  setAdminTotpRedisForTests,
  totpFor,
  type TotpRedis,
} from "../lib/admin-totp.ts";

const KEY = Buffer.alloc(32, 9);
const EPOCH_A = ADMIN_MFA_EPOCH_MIN;
const EPOCH_B = ADMIN_MFA_EPOCH_MIN + 17;
const EPOCH_C = ADMIN_MFA_EPOCH_MIN + 29;
const EPOCH_D = ADMIN_MFA_EPOCH_MIN + 41;
const ENV = {
  NODE_ENV: "development",
  MIAHA_TOTP_TEST: "1",
  ADMIN_TOTP_KEY: KEY.toString("base64"),
  ADMIN_EMAIL: "admin.hash-check@example.test",
};

function memoryRedis(): TotpRedis & { fields: Record<string, string>; hashes: Map<string, Record<string, string>> } {
  const hashes = new Map<string, Record<string, string>>();
  const present = (key: string) => {
    const value = hashes.get(key);
    return Boolean(value && Object.keys(value).length > 0);
  };
  const bucket = (key: string) => {
    let value = hashes.get(key);
    if (!value) {
      value = {};
      hashes.set(key, value);
    }
    return value;
  };
  return {
    hashes,
    get fields() {
      return hashes.get(ADMIN_TOTP_KEY_NAME) ?? {};
    },
    async eval(script: string, keys: string[], args: string[]) {
      const recordKey = keys[0];
      const policyKey = keys[1];
      const record = hashes.get(recordKey);
      const policy = hashes.get(policyKey);
      if (script === ADMIN_TOTP_READ_SCRIPT) {
        return [Object.entries(record ?? {}).flat(), Object.entries(policy ?? {}).flat()];
      }
      if (script === ADMIN_TOTP_GENERATION_SCRIPT) {
        if (!record || !policy || policy.generation !== record.generation) return null;
        return policy.generation;
      }
      if (script === ADMIN_TOTP_ACTIVATE_SCRIPT) {
        if (present(recordKey)) return 0;
        const epoch = Number(args[5]);
        if (!Number.isSafeInteger(epoch) || epoch < 4_503_599_627_370_496) return 0;
        if (present(policyKey)) {
          if (policy?.enforced !== "1" || policy.generation === args[5]) return 0;
        }
        const written = bucket(recordKey);
        [written.status, written.generation, written.secret, written.iv, written.tag, written.key_id, written.last_step] =
          ["active", args[5], args[0], args[1], args[2], args[3], args[4]];
        for (const hash of args.slice(6)) written[`recovery:${hash}`] = "1";
        const saved = bucket(policyKey);
        saved.enforced = "1";
        saved.generation = args[5];
        return epoch;
      }
      if (script === ADMIN_TOTP_ACCEPT_SCRIPT) {
        if (!policy || policy.enforced !== "1" || policy.generation !== args[0]) return 0;
        if (!record || record.status !== "active" || record.generation !== args[0]) return 0;
        if (Number(args[1]) <= Number(record.last_step)) return 0;
        record.last_step = args[1];
        return 1;
      }
      if (script === ADMIN_TOTP_RECOVERY_SCRIPT) {
        if (!policy || policy.enforced !== "1" || policy.generation !== args[0]) return 0;
        if (!record || record.status !== "active" || record.generation !== args[0]) return 0;
        const field = `recovery:${args[1]}`;
        if (record[field] !== "1") return 0;
        delete record[field];
        return 1;
      }
      if (script === ADMIN_TOTP_REPLACE_SCRIPT) {
        const epoch = Number(args[6]);
        if (!Number.isSafeInteger(epoch) || epoch < 4_503_599_627_370_496 || args[6] === args[0]) return 0;
        if (!policy || policy.enforced !== "1" || policy.generation !== args[0]) return 0;
        if (!record || record.status !== "active" || record.generation !== args[0]) return 0;
        for (const name of Object.keys(record)) if (name.startsWith("recovery:")) delete record[name];
        [record.generation, record.secret, record.iv, record.tag, record.key_id, record.last_step] =
          [args[6], args[1], args[2], args[3], args[4], args[5]];
        for (const hash of args.slice(7)) record[`recovery:${hash}`] = "1";
        policy.enforced = "1";
        policy.generation = args[6];
        return epoch;
      }
      throw new Error("unexpected script");
    },
  };
}

function walk(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (name === "node_modules" || name.startsWith(".next")) continue;
    if (statSync(path).isDirectory()) walk(path, found);
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) found.push(path);
  }
  return found;
}

describe("administrator authenticator", () => {
  const now = 1_700_000_030_000;
  let redis: ReturnType<typeof memoryRedis>;

  beforeEach(() => {
    resetAdminTotpForTests();
    setAdminTotpNowForTests(now);
    setAdminTotpEpochsForTests([EPOCH_A, EPOCH_B, EPOCH_C, EPOCH_D]);
    redis = memoryRedis();
    setAdminTotpRedisForTests(redis);
  });

  it("keeps the encryption and recovery keys separate", () => {
    const keys = separateAdminTotpKeys(KEY);
    assert.equal(keys.encryption.length, 32);
    assert.equal(keys.recovery.length, 32);
    assert.notEqual(keys.encryption.toString("hex"), keys.recovery.toString("hex"));
    assert.notEqual(keys.encryption.toString("hex"), KEY.toString("hex"));
  });

  it("creates eight high-entropy recovery codes", () => {
    const codes = createRecoveryCodes();
    assert.equal(codes.length, 8);
    assert.equal(new Set(codes).size, 8);
    for (const code of codes) {
      assert.equal(canonicalRecoveryCode(code), code);
      assert.equal(code.length, 26);
    }
  });

  it("allows password-only authentication only before a record exists", async () => {
    assert.deepEqual(await readAdminMfaSnapshot(ENV), { required: false, generation: null, unavailable: false });
    assert.equal(adminMfaAllows("admin", undefined, await readAdminMfaSnapshot(ENV)), true);
    assert.equal((await consumeAdminSecondFactor("", ENV)).ok, true);
  });

  it("stores the enrollment code as already used and rejects a password-only token", async () => {
    const secret = authenticatorSecret();
    const recoveryCodes = createRecoveryCodes();
    const code = totpFor(secret, "admin").generate({ timestamp: now });
    const activated = await activateAdminTotp({ env: ENV, redis, secret, code, recoveryCodes, now });
    assert.deepEqual(activated, { ok: true, generation: EPOCH_A });
    const snapshot = await readAdminMfaSnapshot({ ...ENV });
    assert.equal(snapshot.required, true);
    assert.equal(snapshot.generation, EPOCH_A);
    assert.equal(snapshot.unavailable, false);
    assert.equal(adminMfaAllows("admin", undefined, snapshot), false);
    assert.equal(adminMfaAllows("admin", EPOCH_A, snapshot), true);
    assert.equal((await consumeAdminSecondFactor(code, ENV)).ok, false);
    const later = now + 30_000;
    setAdminTotpNowForTests(later);
    const nextCode = totpFor(secret, "admin").generate({ timestamp: later });
    const accepted = await consumeAdminSecondFactor(nextCode, ENV);
    assert.deepEqual(accepted, { ok: true, generation: EPOCH_A, amr: "pwd+otp" });
    assert.equal((await consumeAdminSecondFactor(nextCode, ENV)).ok, false);
    const recovery = await consumeAdminSecondFactor(recoveryCodes[0], ENV);
    assert.deepEqual(recovery, { ok: true, generation: EPOCH_A, amr: "pwd+recovery" });
    assert.equal((await consumeAdminSecondFactor(recoveryCodes[0], ENV)).ok, false);
    assert.equal((await consumeAdminSecondFactor(recoveryCodes[1], ENV)).ok, true);
  });

  it("does not restore password-only authentication when the MFA flag is removed", async () => {
    const secret = authenticatorSecret();
    const code = totpFor(secret, "admin").generate({ timestamp: now });
    assert.equal((await activateAdminTotp({
      env: { ...ENV, ADMIN_MFA_REQUIRED: "1" },
      redis,
      secret,
      code,
      recoveryCodes: createRecoveryCodes(),
      now,
    })).ok, true);
    const snapshot = await readAdminMfaSnapshot(ENV);
    assert.equal(snapshot.required, true);
    assert.equal(adminMfaAllows("admin", undefined, snapshot), false);
    assert.equal((await consumeAdminSecondFactor("", ENV)).ok, false);
  });

  it("fails closed for an invalid key, a malformed record, or unavailable Redis", async () => {
    const secret = authenticatorSecret();
    const code = totpFor(secret, "admin").generate({ timestamp: now });
    await activateAdminTotp({ env: ENV, redis, secret, code, recoveryCodes: createRecoveryCodes(), now });
    const wrongKey = { ...ENV, ADMIN_TOTP_KEY: Buffer.alloc(32, 4).toString("base64") };
    assert.equal((await readAdminMfaSnapshot(wrongKey)).unavailable, true);
    assert.equal((await consumeAdminSecondFactor(code, wrongKey)).ok, false);
    redis.fields.status = "disabled";
    assert.equal((await readAdminMfaSnapshot(ENV)).unavailable, true);
    setAdminTotpRedisForTests(null, true);
    assert.equal((await readAdminMfaSnapshot({ ...ENV, REDIS_URL: "redis://127.0.0.1:1" })).unavailable, true);
    resetAdminTotpForTests();
    assert.equal((await readAdminMfaSnapshot({ NODE_ENV: "production", MIAHA_TOTP_TEST: "1" })).unavailable, true);
    assert.equal((await readAdminMfaSnapshot({ NODE_ENV: "development" })).unavailable, true);
    assert.deepEqual(await readAdminMfaSnapshot({ NODE_ENV: "development", MIAHA_TOTP_TEST: "1" }), {
      required: false,
      generation: null,
      unavailable: false,
    });
  });

  it("rejects an older generation after replacement", async () => {
    const first = authenticatorSecret();
    const firstCode = totpFor(first, "admin").generate({ timestamp: now });
    await activateAdminTotp({ env: ENV, redis, secret: first, code: firstCode, recoveryCodes: createRecoveryCodes(), now });
    const second = authenticatorSecret();
    const replacedAt = now + 30_000;
    const secondCode = totpFor(second, "admin").generate({ timestamp: replacedAt });
    const replaced = await replaceAdminTotp({
      env: ENV,
      redis,
      expectedGeneration: EPOCH_A,
      secret: second,
      code: secondCode,
      recoveryCodes: createRecoveryCodes(),
      now: replacedAt,
    });
    assert.deepEqual(replaced, { ok: true, generation: EPOCH_B });
    const third = authenticatorSecret();
    const repeated = await replaceAdminTotp({
      env: ENV,
      redis,
      expectedGeneration: EPOCH_A,
      secret: third,
      code: totpFor(third, "admin").generate({ timestamp: replacedAt }),
      recoveryCodes: createRecoveryCodes(),
      now: replacedAt,
    });
    assert.equal(repeated.ok, false);
    const snapshot = await readAdminMfaSnapshot(ENV);
    assert.equal(snapshot.generation, EPOCH_B);
    assert.equal(adminMfaAllows("admin", EPOCH_A, snapshot), false);
    assert.equal(adminMfaAllows("admin", EPOCH_B, snapshot), true);
    setAdminTotpNowForTests(replacedAt + 30_000);
    const oldCode = totpFor(first, "admin").generate({ timestamp: replacedAt + 30_000 });
    assert.equal((await consumeAdminSecondFactor(oldCode, ENV)).ok, false);
  });

  it("does not restore password-only authentication when the authenticator record is lost", async () => {
    const secret = authenticatorSecret();
    const code = totpFor(secret, "admin").generate({ timestamp: now });
    const activated = await activateAdminTotp({
      env: ENV,
      redis,
      secret,
      code,
      recoveryCodes: createRecoveryCodes(),
      now,
    });
    assert.equal(activated.ok, true);
    redis.hashes.delete(ADMIN_TOTP_KEY_NAME);
    const deleted = await readAdminMfaSnapshot(ENV);
    assert.deepEqual(deleted, { required: true, generation: null, unavailable: true });
    assert.equal(adminMfaAllows("admin", EPOCH_A, deleted), false);
    assert.equal(adminMfaAllows("admin", undefined, deleted), false);
    assert.equal((await consumeAdminSecondFactor("", ENV)).ok, false);
    redis.hashes.set(ADMIN_TOTP_KEY_NAME, { status: "disabled", generation: String(EPOCH_A) });
    assert.equal((await readAdminMfaSnapshot(ENV)).unavailable, true);
    redis.hashes.delete(ADMIN_TOTP_KEY_NAME);
    const recoveredSecret = authenticatorSecret();
    const recovered = await activateAdminTotp({
      env: ENV,
      redis,
      secret: recoveredSecret,
      code: totpFor(recoveredSecret, "admin").generate({ timestamp: now }),
      recoveryCodes: createRecoveryCodes(),
      now,
    });
    assert.deepEqual(recovered, { ok: true, generation: EPOCH_B });
    const snapshot = await readAdminMfaSnapshot(ENV);
    assert.equal(snapshot.required, true);
    assert.equal(snapshot.unavailable, false);
    assert.equal(adminMfaAllows("admin", EPOCH_A, snapshot), false);
    assert.equal(adminMfaAllows("admin", EPOCH_B, snapshot), true);
    assert.equal((await consumeAdminSecondFactor(code, ENV)).ok, false);
  });

  it("fails closed when the enforcement policy is missing and does not reuse its generation", async () => {
    const secret = authenticatorSecret();
    await activateAdminTotp({
      env: ENV,
      redis,
      secret,
      code: totpFor(secret, "admin").generate({ timestamp: now }),
      recoveryCodes: createRecoveryCodes(),
      now,
    });
    redis.hashes.delete(ADMIN_MFA_POLICY_KEY);
    const missing = await readAdminMfaSnapshot(ENV);
    assert.deepEqual(missing, { required: true, generation: null, unavailable: true });
    assert.equal((await consumeAdminSecondFactor("000000", ENV)).ok, false);
    const replacement = authenticatorSecret();
    assert.equal((await replaceAdminTotp({
      env: ENV,
      redis,
      expectedGeneration: EPOCH_A,
      secret: replacement,
      code: totpFor(replacement, "admin").generate({ timestamp: now }),
      recoveryCodes: createRecoveryCodes(),
      now,
    })).ok, false);
    redis.hashes.delete(ADMIN_TOTP_KEY_NAME);
    const later = now + 60_000;
    const fresh = authenticatorSecret();
    const enrolled = await activateAdminTotp({
      env: ENV,
      redis,
      secret: fresh,
      code: totpFor(fresh, "admin").generate({ timestamp: later }),
      recoveryCodes: createRecoveryCodes(),
      now: later,
    });
    assert.deepEqual(enrolled, { ok: true, generation: EPOCH_C });
    const snapshot = await readAdminMfaSnapshot(ENV);
    assert.equal(adminMfaAllows("admin", EPOCH_A, snapshot), false);
    assert.equal(adminMfaAllows("admin", EPOCH_C, snapshot), true);
  });

  it("issues a new epoch after both Redis keys are deleted at once", async () => {
    const secret = authenticatorSecret();
    const activated = await activateAdminTotp({
      env: ENV,
      redis,
      secret,
      code: totpFor(secret, "admin").generate({ timestamp: now }),
      recoveryCodes: createRecoveryCodes(),
      now,
    });
    assert.equal(activated.ok && activated.generation, EPOCH_A);
    redis.hashes.delete(ADMIN_TOTP_KEY_NAME);
    redis.hashes.delete(ADMIN_MFA_POLICY_KEY);
    assert.equal((await readAdminMfaSnapshot({ ...ENV, NODE_ENV: "production", MIAHA_TOTP_TEST: "1" })).unavailable, true);
    assert.equal((await readAdminMfaSnapshot({ NODE_ENV: "production" })).unavailable, true);
    const wiped = await readAdminMfaSnapshot(ENV);
    assert.deepEqual(wiped, { required: false, generation: null, unavailable: false });
    assert.equal(adminMfaAllows("admin", EPOCH_A, wiped), false);
    assert.equal(adminMfaAllows("admin", undefined, wiped), true);
    const fresh = authenticatorSecret();
    const enrolled = await activateAdminTotp({
      env: ENV,
      redis,
      secret: fresh,
      code: totpFor(fresh, "admin").generate({ timestamp: now }),
      recoveryCodes: createRecoveryCodes(),
      now,
    });
    assert.equal(enrolled.ok && enrolled.generation, EPOCH_B);
    const snapshot = await readAdminMfaSnapshot(ENV);
    assert.equal(adminMfaAllows("admin", EPOCH_A, snapshot), false);
    assert.equal(adminMfaAllows("admin", EPOCH_B, snapshot), true);
  });

  it("rejects production enrollment and a forged middleware state", async () => {
    assert.equal(adminTotpSetupPermitted({
      NODE_ENV: "production",
      MIAHA_TOTP_TEST: "1",
      MIAHA_TOTP_SETUP_TOKEN: "unit-test-setup-token",
      VERCEL: "1",
    }), false);
    assert.equal(adminTotpSetupPermitted({
      NODE_ENV: "development",
      VERCEL: "1",
      MIAHA_TOTP_TEST: "1",
    }), false);
    assert.equal(adminTotpSetupPermitted({ NODE_ENV: "development", MIAHA_TOTP_TEST: "1" }), true);
    const route = readFileSync(join("app", "api", "internal", "admin-totp-setup", "route.ts"), "utf8");
    const guard = route.indexOf("if (!adminTotpSetupPermitted(process.env)) return hidden();");
    assert.ok(guard > route.indexOf("export async function POST"));
    assert.ok(guard < route.indexOf("activateAdminTotp({"));
    const secret = "phase-4-middleware-proof";
    const nonce = "nonce-before-activation-000000000001";
    const nextNonce = "nonce-after-replacement-000000000002";
    const inactive = { required: false, generation: null, unavailable: false };
    const proof = await adminMfaProof(secret, inactive, nonce);
    assert.equal(await adminMfaProofMatches(secret, { ...inactive, proof }, nonce), true);
    assert.equal(await adminMfaProofMatches(secret, { ...inactive, proof }, nextNonce), false);
    const active = { required: true, generation: EPOCH_A, unavailable: false };
    const activeProof = await adminMfaProof(secret, active, nextNonce);
    assert.equal(await adminMfaProofMatches(secret, { ...active, proof: activeProof }, nextNonce), true);
    assert.equal(await adminMfaProofMatches(secret, { ...inactive, proof }, nextNonce), false);
    assert.equal(interpretAdminMfaResponse(200, { ...inactive, proof }, true, true).required, false);
    assert.equal(interpretAdminMfaResponse(200, { ...inactive, proof }, false, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(200, { ...inactive, proof: "forged-proof-value" }, false, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(200, { required: false, unavailable: false, generation: null }, false, false).unavailable, true);
    assert.equal(interpretAdminMfaResponse(503, null, false, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(0, null, false, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(200, { required: true, unavailable: true, generation: null, proof }, true, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(200, { required: false, unavailable: false, generation: 4, proof }, true, true).unavailable, true);
    assert.equal(interpretAdminMfaResponse(200, { required: true, unavailable: false, generation: null, proof }, true, true).unavailable, true);
    const middleware = readFileSync("middleware.ts", "utf8");
    assert.equal(middleware.includes("interpretAdminMfaResponse"), true);
    assert.equal(middleware.includes("x-miaha-mfa-nonce"), true);
    assert.equal(middleware.includes('redirect: "manual"'), true);
  });

  it("keeps authenticator material out of browser and middleware code", () => {
    const forbidden = walk("app").concat(walk("components")).concat(["middleware.ts"]);
    const allowed = new Set([
      join("app", "api", "internal", "admin-totp-setup", "route.ts"),
      join("app", "api", "internal", "admin-mfa", "route.ts"),
    ]);
    for (const path of forbidden) {
      const source = readFileSync(path, "utf8");
      if (source.includes("use client") || path.replaceAll("\\", "/").startsWith("components/")) {
        assert.equal(source.includes("ADMIN_TOTP_KEY"), false, path);
      }
      if (!allowed.has(path)) {
        assert.equal(/from ["']otpauth["']/.test(source), false, path);
        assert.equal(/from ["'][^"']*admin-totp["']/.test(source), false, path);
      }
    }
    const middleware = readFileSync("middleware.ts", "utf8");
    assert.equal(middleware.includes("node:crypto"), false);
    assert.equal(middleware.includes("ioredis"), false);
    assert.equal(middleware.includes("admin-mfa-decision"), true);
  });
});
